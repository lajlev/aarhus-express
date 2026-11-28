import { openGame } from './test/lib/game.mjs';

let exitCode = 0;

for (const classic of [false, true]) {
  const mode = classic ? 'classic' : 'realistic';
  const t = await openGame();
  const check = (name, ok, info) => t.check(`${mode}: ${name}`, ok, info);
  const openRent = async (pointer = false) => {
    await t.press('j');
    if (pointer) await t.page.mouse.click(872, 104);
    else await t.press('ArrowLeft');
    await t.waitFor(() => {
      const app = window.__game.scene.getScene('JobApp');
      return app.scene.isActive() && app.tabs[app.tab] === 'rent';
    });
  };
  const select = async (type) => {
    const idx = await t.G(() => {
      const app = window.__game.scene.getScene('JobApp');
      return { current: app.sel.rent, types: app.rows().map((row) => row.type) };
    });
    const delta = idx.types.indexOf(type) - idx.current;
    if (!idx.types.includes(type)) throw new Error(`Missing rental offer: ${type}`);
    for (let i = 0; i < Math.abs(delta); i++) await t.press(delta > 0 ? 'ArrowDown' : 'ArrowUp');
  };
  const rental = (type) => t.G((wanted) => {
    const g = window.__game.scene.getScene('Game');
    const record = g.ctx.state.economy.rentals.find((r) => r.type === wanted);
    const v = g.vehicles.find((vehicle) => record && vehicle._rentalUid === record.uid);
    return record && v && {
      uid: record.uid, endsAt: record.endsAt, x: v.x, y: v.y,
      distance: Math.hypot(v.x - g.player.px, v.y - g.player.py) / 8,
      legal: v.rentedBy === 'player' && v.playerUsable,
      dry: !g.world.isWater(v.x, v.y) && !g.world.isBuilding(v.x, v.y),
      atHome: Math.hypot(v.x - g.ctx.home.parkX, v.y - g.ctx.home.parkY) < 80,
      driving: g.player.vehicle === v,
    };
  }, type);

  try {
    await t.newGame(classic ? { theft: true, criminalMissions: true, mayhem: true } : {});
    const elsewhere = await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      const { x, y } = g.world.landmark('radhus');
      const spot = g.world.findFreeSpot(x, y);
      const nearestShop = Math.min(...g.systems.economy.fleet.getShops().map((s) => Math.hypot(s.x - spot.x, s.y - spot.y)));
      return { ...spot, nearestShop };
    });
    check('start outside interaction range of a shop', elsewhere.nearestShop > 80, elsewhere);
    await t.teleport(elsewhere.x, elsewhere.y);
    await openRent(classic);
    const options = (await t.state()).options;
    check('game mode matches requested options', ['theft', 'criminalMissions', 'mayhem'].every((key) => options[key] === classic));

    const type = classic ? 'smallcar' : 'ebike';
    const baselinePrice = classic ? 100 : 34;
    if (!classic) {
      await select('van');
      await t.press('=');
      await t.press('=');
      const before = await t.state();
      await t.press('Enter');
      check('unaffordable booking stays in the app and leaves balance unchanged',
        await t.G(() => window.__game.scene.getScene('JobApp').msg === 'Not enough money') && (await t.state()).money === before.money);
      await t.press('-');
      await t.press('-');
      await t.G(() => window.__bus.emit('police:licence', { banned: true }));
      await select('smallcar');
      await t.press('Enter');
      check('driving ban blocks hatchback checkout',
        await t.G(() => window.__game.scene.getScene('JobApp').msg.includes('licence is suspended')) && !(await rental('smallcar')));
      await t.G(() => window.__bus.emit('police:licence', { banned: false }));
    }
    await select(type);
    const shown = await t.G(() => {
      const app = window.__game.scene.getScene('JobApp');
      return app.rows()[app.sel.rent];
    });
    check('four-hour quote matches the configured rate', shown.type === type && shown.price === baselinePrice && !shown.reason, shown);
    await t.shot(`rent-${mode}-catalog`);
    const before = await t.state();
    if (!classic) {
      await t.teleport(-1000, -1000);
      await t.press('Enter');
      check('no pickup space leaves booking and balance unchanged', !(await rental(type)) && (await t.state()).money === before.money
        && await t.G(() => window.__game.scene.getScene('JobApp').msg.startsWith('No pickup space')));
      await t.teleport(elsewhere.x, elsewhere.y);
    }
    if (classic) await t.page.mouse.click(824, 623);
    else await t.press('Enter');
    await t.waitFor(() => window.__game.scene.isActive('Game'));
    const after = await t.state();
    const pickup = await rental(type);
    check('booking charges once, creates a legal vehicle nearby and sets a four-hour expiry',
      pickup?.legal && pickup.dry && pickup.distance < 50 && after.money === before.money - baselinePrice && Math.abs(pickup.endsAt - before.clock - 240) < 0.01, pickup);
    if (!pickup) throw new Error('Booking did not create a vehicle');
    await t.shot(`rent-${mode}-pickup`);

    // Use normal in-world entry from beside the rental.
    await t.teleport(pickup.x, pickup.y);
    await t.press('e');
    check('rental can be ridden without theft', (await rental(type))?.driving && await t.G(() => {
      const g = window.__game.scene.getScene('Game');
      return g.ctx.state.stats.stolen === 0 && g.ctx.state.heat === 0;
    }));
    await t.press('e');

    await openRent();
    await select(type);
    if (!classic) await t.page.mouse.click(522, 189);
    const preExtend = await t.state();
    await t.press('Enter');
    const extended = await rental(type);
    const extensionCost = preExtend.money - (await t.state()).money;
    check('extension keeps the same vehicle and charges the selected quote',
      extended?.uid === pickup.uid && Math.abs(extended.endsAt - pickup.endsAt - (classic ? 240 : 720)) < 1e-6
      && extensionCost === 100, { ...extended, extensionCost });

    // Reopen the game through its normal Continue path.
    await t.page.reload();
    await t.waitFor(() => window.__game?.scene.isActive('CitySelect'));
    await t.press('Enter');
    await t.waitFor(() => window.__game?.scene.isActive('CharacterSelect'));
    await t.press('Enter');
    await t.waitForGame();
    await t.waitSim(1);
    const restored = await rental(type);
    check('Continue restores the paid rental at home with its extended expiry',
      restored?.uid === pickup.uid && restored.endsAt === extended?.endsAt && restored.legal && restored.atHome, restored);
    if (!restored) throw new Error('Continue did not restore the rental');
    await t.teleport(restored.x, restored.y);
    await t.press('e');
    check('restored rental is usable', (await rental(type))?.driving);
    await t.G((endsAt) => {
      const g = window.__game.scene.getScene('Game');
      g.ctx.state.economy.clock = endsAt - 0.5;
    }, restored.endsAt);
    await t.waitSim(1);
    const returned = await t.G((uid) => {
      const g = window.__game.scene.getScene('Game');
      return !g.player.vehicle && !g.vehicles.some((v) => v._rentalUid === uid)
        && !g.ctx.state.economy.rentals.some((r) => r.uid === uid);
    }, restored.uid);
    check('expiry returns the vehicle while being ridden', returned);

    const otherType = classic ? 'ebike' : 'smallcar';
    await t.teleport(elsewhere.x, elsewhere.y);
    await openRent();
    await select(otherType);
    await t.press('Enter');
    const other = await rental(otherType);
    check(`also books the ${classic ? 'e-bike' : 'hatchback'} for nearby legal pickup`, other?.legal && other.distance < 50, other);
  } catch (err) {
    check('playthrough completes', false, String(err));
  } finally {
    exitCode |= t.finish();
    await t.close();
  }
}
process.exit(exitCode);
