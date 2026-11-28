import { env, openGame } from './test/lib/game.mjs';

let exitCode = 0;
for (const classic of [false, true]) {
  const mode = classic ? 'classic' : 'realistic';
  const t = await openGame({ shotsDir: env.shots('screenshots/roadside') });
  const check = (name, ok, info) => t.check(`${mode}: ${name}`, ok, info);
  const openSOS = async () => {
    await t.press('j');
    await t.press('ArrowLeft');
    await t.press('ArrowLeft');
    await t.waitFor(() => {
      const app = window.__game.scene.getScene('JobApp');
      return app.scene.isActive() && app.tabs[app.tab] === 'sos';
    });
  };
  const waitStage = (action) => t.waitFor((action) => {
    const s = window.__game.scene.getScene('Game').systems.missions.careers.tow.shift;
    return s?.job.stages[s.job.stageIndex].action === action;
  }, action);
  const parkBeside = () => t.G(() => {
    const g = window.__game.scene.getScene('Game');
    const s = g.systems.missions.careers.tow.shift;
    const target = s.target;
    const distance = 7 * 8;
    Object.assign(s.vehicle, {
      x: target.x + Math.cos(target.angle) * distance,
      y: target.y + Math.sin(target.angle) * distance,
      angle: target.angle, vx: 0, vy: 0, spin: 0,
    });
  });

  try {
    await t.newGame(classic ? { theft: true, criminalMissions: true, mayhem: true } : {});
    const windowOptions = (await t.state()).options;
    check('correct game mode', ['theft', 'criminalMissions', 'mayhem'].every((key) => classic === windowOptions[key]));
    const before = await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      const { roadside, traffic } = g.systems;
      const p = g.world.landmark('dokk1');
      const spot = traffic.findKerbSpotNear(p.x, p.y, 'smallcar');
      if (!spot) throw new Error('No kerb for test vehicle');
      const v = g.spawnVehicle('smallcar', spot.x, spot.y, { angle: spot.a, owned: true });
      const exit = v.exitPoint();
      Object.assign(g.player, { x: exit.x, y: exit.y });
      roadside.drivingLeft = 0.1;
      window.ownedSOS = v;
      return { money: g.ctx.state.money, bills: g.systems.economy.bills.list.length };
    });
    await t.press('e');
    check('entered owned car through normal input', await t.G(() => window.__game.scene.getScene('Game').player.vehicle === window.ownedSOS));
    await t.holdSim('w', 1);
    check('rare-failure clock disabled the moving owned car without a charge', await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      return window.ownedSOS.state === 'broken' && !window.ownedSOS.drivable && g.systems.economy.bills.list.length === 0;
    }));
    await openSOS();
    if (!classic) await t.shot('recovery-call');
    await t.press('Enter');
    const bill = await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      const list = g.systems.economy.bills.list;
      const bill = list.at(-1);
      return { count: list.length, money: g.ctx.state.money, bill, day: g.systems.economy.getClock().day, duplicate: g.systems.roadside.call(window.ownedSOS).ok };
    });
    check('call adds one 300 kr bill due in seven days and keeps the cash balance', bill.count === before.bills + 1 && bill.money === before.money && bill.bill?.kind === 'tow' && bill.bill.amount === 300 && bill.bill.dueDay === bill.day + 7 && !bill.duplicate, bill);
    await t.waitFor(() => window.ownedSOS.state === 'ok');
    check('owned vehicle recovered to its home and released the driver', await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      return !g.player.vehicle && Math.hypot(window.ownedSOS.x - g.world.home.parkX, window.ownedSOS.y - g.world.home.parkY) < 120 * 8;
    }));

    if (!classic) {
      const replacement = await t.G(() => {
        const g = window.__game.scene.getScene('Game');
        const { economy, roadside } = g.systems;
        const book = economy.fleet.rentNearby('electriccar', 4);
        if (!book.ok) throw new Error(book.reason);
        const r = g.ctx.state.economy.rentals.find((r) => r.type === 'electriccar');
        const v = g.vehicles.find((v) => v._rentalUid === r.uid);
        window.rentedSOS = v;
        v.breakDown();
        return { endsAt: r.endsAt, paid: g.ctx.state.money, free: roadside.requests().find((q) => q.vehicle === v)?.fee === 0 };
      });
      await openSOS();
      await t.press('Enter');
      await t.waitFor(() => window.rentedSOS.state === 'ok');
      check('rental reinstated nearby for free with original expiry', replacement.free && await t.G((r) => {
        const g = window.__game.scene.getScene('Game');
        const v = window.rentedSOS;
        return Math.hypot(g.player.px - v.x, g.player.py - v.y) < 960 && !v.towCarrier &&
          g.ctx.state.money === r.paid && g.ctx.state.economy.rentals.find((q) => q.uid === v._rentalUid)?.endsAt === r.endsAt &&
          g.systems.economy.bills.list.length === 1;
      }, replacement));
    }

    const ambient = await t.waitFor(() => {
      const g = window.__game.scene.getScene('Game');
      const { roadside, traffic } = g.systems;
      const v = [...roadside.incidents.keys()].find((v) => v.state === 'broken');
      if (v) return { stopped: !v.driver && v.speedMps < 0.5, reserved: roadside.incidents.get(v).claimed, detached: !traffic.isTrafficCar(v) };
      roadside.npcIn = 0; // shorten the random interval, leaving candidate selection in production code
      return false;
    });
    const incident = await ambient.jsonValue();
    check('ambient traffic breakdown moves an AI car out of circulation', incident.stopped && !incident.reserved && incident.detached, incident);
    check('Aarhus Havn depot is available through TaskBoard', await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      return g.systems.missions.board.pins().some((p) => p.key === 'tow:depot');
    }));
    await openSOS();
    if (!classic) await t.shot('sos-shift-start');
    await t.press('Enter');
    const truck = await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      const s = g.systems.missions.careers.tow.shift;
      if (!s) throw new Error(window.__game.scene.getScene('JobApp').msg || 'Tow shift did not start');
      const v = s.vehicle;
      Object.assign(g.player, v.exitPoint());
      return { legal: v.playerUsable, type: v.type, stealable: v.def.stealable, text: g.systems.missions.taskList()[0].type };
    });
    check('SOS truck is supplied as a single legal shift task', truck.legal && truck.type === 'towtruck' && truck.stealable === false && truck.text === 'tow', truck);
    await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      g.cameras.main.centerOn(g.player.px, g.player.py);
    });
    await t.waitSim(0.5);
    if (!classic) await t.shot('tow-truck');
    await t.press('e');
    await waitStage('towHook');

    check('dispatch points at a stopped kerbside breakdown with hazards', await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      const s = g.systems.missions.careers.tow.shift;
      const v = s.target;
      return g.player.vehicle === s.vehicle && g.systems.roadside.incidents.get(v)?.claimed === true &&
        v.state === 'broken' && v.speedMps < 0.5 && !v.driver && !g.world.isBuilding(v.x, v.y) &&
        !g.world.isWater(v.x, v.y) && !g.systems.traffic.isTrafficCar(v);
    }));
    await t.press('j');
    await t.press('4');
    check('J Tasks lists the tracked shift', await t.G(() => {
      const a = window.__game.scene.getScene('JobApp');
      return a.rows().some((r) => r.kind === 'active' && r.type === 'tow' && r.tracked);
    }));
    if (!classic) await t.shot('sos-shift-tasks');
    await t.press('Escape');
    await t.press('m');
    check('M map has an active SOS target pin', await t.G(() => window.__game.scene.getScene('Overlay')._pins.some((p) => p.active && p.type === 'tow')));
    if (!classic) await t.shot('sos-shift-map');
    await t.press('Escape');

    const money0 = (await t.state()).money;
    for (let i = 0; i < 3; i++) {
      await waitStage('towHook');
      if (!classic && i === 0) {
        await t.G(() => {
          const g = window.__game.scene.getScene('Game');
          const { target, vehicle } = g.systems.missions.careers.tow.shift;
          const dist = 11 * 8;
          Object.assign(vehicle, { x: target.x + Math.cos(target.angle) * dist, y: target.y + Math.sin(target.angle) * dist, angle: target.angle, vx: 0, vy: 0, spin: 0 });
          g.cameras.main.centerOn(vehicle.x, vehicle.y);
        });
        await t.waitFor(() => Math.floor(window.__sim.simMs / 420) % 2 === 0);
        await t.shot('roadside-breakdown');
      }
      await parkBeside();
      await waitStage('towDrop');
      check(`tow ${i + 1}: customer is on the flatbed`, await t.G(() => {
        const s = window.__game.scene.getScene('Game').systems.missions.careers.tow.shift;
        return s.target.towCarrier === s.vehicle;
      }));
      if (!classic && i === 0) await t.shot('tow-loaded');
      await t.G((garnish) => {
        const g = window.__game.scene.getScene('Game');
        const s = g.systems.missions.careers.tow.shift;
        if (garnish) g.systems.economy.bills.issue({ amount: 700, label: 'Test collection', status: 'collection' });
        Object.assign(s.vehicle, { x: s.depot.x, y: s.depot.y, vx: 0, vy: 0, spin: 0 });
      }, i === 0);
      await t.waitFor((count) => window.__game.scene.getScene('Game').ctx.state.jobs.tow.tows === count, i + 1);
    }
    check('three tows paid through the normal job path with 30% garnishment', await t.G((money0) => {
      const g = window.__game.scene.getScene('Game');
      const tow = g.ctx.state.jobs.tow;
      const bills = g.systems.economy.bills;
      return tow.earned === 720 && tow.tows === 3 && g.ctx.state.money - money0 === 504 &&
        bills.owed(bills.list.find((b) => b.status === 'collection')) === 484 &&
        !g.systems.missions.careers.tow.shift && !g.systems.missions.jobOfCareer('tow') &&
        !g.vehicles.some((v) => v.jobVehicle && v.type === 'towtruck');
    }, money0));

    if (classic) {
      await t.setScale(1);
      await t.G(() => {
        const g = window.__game.scene.getScene('Game');
        const p = g.world.landmark('ringgaden');
        const spot = g.systems.traffic.findKerbSpotNear(p.x, p.y, 'smallcar');
        if (!spot) throw new Error('No starting location for the pursuit');
        const v = g.spawnVehicle('smallcar', spot.x, spot.y, { angle: spot.a, owned: true });
        Object.assign(g.player, v.exitPoint());
        g.cameras.main.centerOn(v.x, v.y);
        g.player.tryEnter(g.vehicles);
        const police = g.systems.police;
        police._playerPos();
        police.addHeat(5, 'performance test');
        // Populate the chase with the production spawner before taking the performance sample.
        for (let attempt = 0; attempt < 20 && police.units.length < 6; attempt++) police._spawnChaser();
      });
      await t.waitFor(() => {
        const g = window.__game.scene.getScene('Game');
        return g.systems.police.getLevel() === 5 && g.systems.police.isPursuit() && g.systems.police.units.length >= 6 && g.systems.traffic.cars.filter((v) => !v.def.cyclist).length >= 26;
      });
      await t.holdSim('w', 2);
      const result = await t.G(() => {
        const g = window.__game.scene.getScene('Game');
        return { fps: Math.round(window.__game.loop.actualFps), heat: g.systems.police.getLevel(), units: g.systems.police.units.length, traffic: g.systems.traffic.cars.filter((v) => !v.def.cyclist).length };
      });
      check('heat-5 pursuit stays over 80 fps with full traffic', result.fps >= 80 && result.heat === 5 && result.units >= 6 && result.traffic >= 26, result);
      await t.shot('heat-five');
    }
  } catch (error) {
    check('roadside playthrough', false, error.message);
    await t.shot(`failure-${mode}`);
  } finally {
    exitCode |= t.finish();
    await t.close();
  }
}
process.exitCode = exitCode;
