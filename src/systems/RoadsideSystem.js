// Owns roadside incidents and player recovery. Tow shifts reserve the same
// incident vehicles through claim()/release()/deliver().
import { DEPTH, PX } from '../config.js';
import { bus, EV, listen, pager } from '../core/events.js';
import { SOS } from '../data/roadside.js';

const between = ([min, max]) => min + Math.random() * (max - min);

export class RoadsideSystem {
  constructor(ctx) {
    this.ctx = ctx;
    this.incidents = new Map();
    this.disabled = new Set();
    this.recoveries = new Map();
    this.npcIn = between(SOS.npcInterval);
    this.drivingLeft = between(SOS.drivingInterval);
    const anchor = ctx.world.landmark(SOS.depot);
    this.depot = anchor && { x: anchor.x, y: anchor.y, name: SOS.depotName };
    this.lights = ctx.scene.add.graphics().setDepth(DEPTH.effects - 1);
    listen(ctx.scene, EV.VEHICLE_BROKEN, (event) => this.onBroken(event));
  }

  get player() { return this.ctx.player; }

  onBroken({ vehicle: v }) {
    if (v.jobVehicle) {
      const career = this.ctx.systems.missions.careers;
      this.ctx.scene.time.delayedCall(0, () => {
        if (career.abortShift('vehicle broke down', v)) pager('The company will recover the shift vehicle.', 'warn', 'Dispatch');
      });
      this.ctx.scene.time.delayedCall(6000, () => {
        if (!v.destroyed && v.state === 'broken') this.ctx.removeVehicle(v);
      });
    } else if (v.owned || v.rentedBy === 'player') {
      this.disabled.add(v);
      if (v.def.cyclist && !v.rentedBy) {
        this._dispatch(v, 0);
        return;
      }
      pager(`Your ${v.def.name} broke down. Open J → SOS to request recovery.`, 'warn', SOS.name);
    } else if (!this.incidents.has(v)) {
      this.ctx.scene.time.delayedCall(30000, () => {
        if (!v.destroyed && v.state === 'broken') this.ctx.removeVehicle(v);
      });
    }
  }

  /** Player's disabled vehicles, including those with a truck already en route. */
  requests() {
    return [...this.disabled].filter((v) => !v.destroyed && v.state === 'broken').map((vehicle) => ({
      vehicle, fee: vehicle.rentedBy === 'player' ? 0 : SOS.fee, dispatched: this.recoveries.has(vehicle),
    }));
  }

  call(vehicle) {
    const request = this.requests().find((r) => r.vehicle === vehicle);
    if (!request || request.dispatched) return { ok: false, reason: 'No recovery available for this vehicle' };
    this._dispatch(vehicle, request.fee);
    return { ok: true };
  }

  _dispatch(vehicle, fee) {
    this.recoveries.set(vehicle, { remaining: SOS.responseSeconds, fee, truck: null });
    if (fee) {
      this.ctx.systems.economy.bills.issue({ kind: 'tow', label: 'Roadside recovery', amount: fee, source: SOS.name });
      bus.emit(EV.REQUEST_SAVE, {});
    }
    pager(fee ? `Truck dispatched. ${fee} kr billed to the Bills tab.` : 'Truck dispatched. Recovery is included.', 'info', SOS.name);
  }

  _arrival(v, recovery) {
    const spot = this.ctx.systems.traffic.findKerbSpotNear(v.x, v.y, 'towtruck');
    if (!spot) return;
    const truck = this.ctx.spawnVehicle('towtruck', spot.x, spot.y, { angle: spot.a, tag: 'recovery' });
    recovery.truck = truck;
    this.load(v, truck);
  }

  _homeSpace(v, home, angle) {
    const { world, vehicles } = this.ctx;
    const c = Math.cos(angle), s = Math.sin(angle);
    for (const metres of [0, 5, -5, 10, -10, 15, -15, 20, -20]) {
      const x = home.parkX + c * metres * PX, y = home.parkY + s * metres * PX;
      if (vehicles.some((other) => other !== v && !other.destroyed && Math.hypot(x - other.x, y - other.y) < v.boundR + other.boundR + PX)) continue;
      const half = v.len * 0.5;
      if ([-half, 0, half].every((d) => !world.isBuilding(x + c * d, y + s * d) && !world.isWater(x + c * d, y + s * d))) return { x, y, a: angle };
    }
    return null;
  }

  _recover(v, recovery) {
    const { ctx } = this;
    const home = v.owned && ctx.world.home;
    const anchor = home ? { x: home.parkX, y: home.parkY } : v.owned && this.depot ? this.depot : this.player;
    const x = anchor === this.player ? this.player.px : anchor.x;
    const y = anchor === this.player ? this.player.py : anchor.y;
    const homeAngle = home ? home.angle + Math.PI / 2 : v.angle;
    const kerb = (home && this._homeSpace(v, home, homeAngle)) || ctx.systems.traffic.findKerbSpotNear(x, y, v.type);
    const spot = kerb || ctx.world.findFreeSpot(x + (anchor === this.player ? 4 * PX : 0), y, 160);
    v.x = spot.x;
    v.y = spot.y;
    v.angle = kerb?.a ?? homeAngle;
    v.towCarrier = null;
    v.repair();
    v.sprite.setDepth(DEPTH.vehicle).setPosition(v.x, v.y).setRotation(v.angle);
    bus.emit(EV.VEHICLE_TOWED, { vehicle: v, fee: recovery.fee, x: v.x, y: v.y, home: !!home });
    pager(home ? 'Recovered and repaired. Your vehicle is back at home.' : v.rentedBy ? 'A replacement is ready nearby. Your rental end time stays the same.' : 'Recovered and repaired at the depot.', 'info', SOS.name);
  }

  /** Convert a traffic car at a clear kerb into an incident, or register a dispatched customer already at the kerb. */
  disableTraffic(v, spot) {
    if (!v || !spot || v.destroyed || v.state !== 'ok' || v.owned || v.rentedBy || v.jobVehicle || v.tag || v.def.cyclist || v.driver === 'player') return null;
    const traffic = this.ctx.systems.traffic;
    traffic.releaseVehicle(v);
    v.ai = null;
    v.driver = null;
    v.x = spot.x;
    v.y = spot.y;
    v.angle = spot.a;
    v.vx = v.vy = v.spin = 0;
    v.sprite.setPosition(v.x, v.y).setRotation(v.angle);
    this.incidents.set(v, { remaining: SOS.npcLifetime, claimed: false });
    v.breakDown();
    return v;
  }

  _ambientBreakdown() {
    const traffic = this.ctx.systems.traffic;
    for (const v of traffic.getTrafficCars()) {
      if (v.driver !== 'ai' || v.def.bike || v.def.rails || v.tag || v.patrol || v.fotovogn || v.state !== 'ok') continue;
      const distance = Math.hypot(v.x - this.player.px, v.y - this.player.py);
      if (distance < 30 * PX || distance > 420 * PX || traffic.inView(v.x, v.y, 50)) continue;
      const spot = traffic.findKerbSpotNear(v.x, v.y, v.type);
      if (!spot || Math.hypot(spot.x - v.x, spot.y - v.y) > 45 * PX || traffic.inView(spot.x, spot.y, 50)) continue;
      if (this.disableTraffic(v, spot)) return;
    }
  }

  /** Nearest eligible unclaimed incident, with a bounded search for a fresh roadside customer if needed. */
  claim(origin) {
    let chosen = null;
    let nearest = 650 * PX;
    for (const [v, incident] of this.incidents) {
      if (incident.claimed || v.destroyed || v.state !== 'broken') continue;
      const distance = Math.hypot(v.x - origin.x, v.y - origin.y);
      if (distance < 60 * PX || distance >= nearest) continue;
      chosen = v;
      nearest = distance;
    }
    if (!chosen && this.incidents.size < SOS.maxIncidents) {
      const traffic = this.ctx.systems.traffic;
      const spot = traffic.findRoadsideCustomerSpot(origin.x, origin.y);
      if (spot) {
        const v = this.ctx.spawnVehicle(spot.type, spot.x, spot.y, { angle: spot.a });
        chosen = this.disableTraffic(v, spot);
      }
    }
    if (chosen) this.incidents.get(chosen).claimed = true;
    return chosen;
  }

  load(vehicle, truck) {
    vehicle.towCarrier = truck;
    vehicle.sprite.setDepth(DEPTH.vehicle + 1);
  }

  release(vehicle) {
    const incident = this.incidents.get(vehicle);
    if (!incident) return;
    if (vehicle.towCarrier) this.deliver(vehicle);
    else incident.claimed = false;
  }

  deliver(vehicle) {
    this.incidents.delete(vehicle);
    if (!vehicle.destroyed) this.ctx.removeVehicle(vehicle);
  }

  update(dt) {
    if ((this.npcIn -= dt) <= 0) {
      this.npcIn = between(SOS.npcInterval);
      if (this.incidents.size < SOS.maxIncidents) this._ambientBreakdown();
    }
    const driven = this.player.vehicle;
    if (driven && (driven.owned || driven.rentedBy === 'player') && !driven.def.cyclist &&
        driven.state === 'ok' && driven.speedMps > 2 && !this.ctx.world.isWater(driven.x, driven.y)) {
      if ((this.drivingLeft -= dt) <= 0) {
        this.drivingLeft = between(SOS.drivingInterval);
        driven.breakDown();
      }
    }
    for (const [v, incident] of this.incidents) {
      if (v.destroyed) this.incidents.delete(v);
      else if (!incident.claimed && (incident.remaining -= dt) <= 0) this.deliver(v);
    }
    for (const v of this.disabled) if (v.destroyed || v.state !== 'broken') this.disabled.delete(v);
    for (const [v, recovery] of this.recoveries) {
      recovery.remaining -= dt;
      if (!v.destroyed && v.state === 'broken') {
        if (recovery.remaining > 0) {
          if (recovery.remaining <= 2 && !recovery.arrived && v.speedMps < 0.5) {
            recovery.arrived = true;
            if (this.player.vehicle === v) this.player.exitVehicle();
            this._arrival(v, recovery);
          }
          continue;
        }
        if (this.player.vehicle === v) this.player.exitVehicle();
        this._recover(v, recovery);
      } else {
        v.towCarrier = null;
        if (!v.destroyed) v.sprite.setDepth(DEPTH.vehicle);
      }
      if (recovery.truck && !recovery.truck.destroyed) this.ctx.removeVehicle(recovery.truck);
      this.recoveries.delete(v);
      this.disabled.delete(v);
    }
  }

  draw(time) {
    const g = this.lights;
    g.clear();
    if (Math.floor(time / 420) % 2) return;
    g.fillStyle(0xffb02e);
    for (const v of this.incidents.keys()) this._drawLamps(v);
    for (const v of this.disabled) this._drawLamps(v);
    for (const { truck } of this.recoveries.values()) {
      if (truck && !truck.destroyed) g.fillCircle(truck.x, truck.y, 3);
    }
  }

  _drawLamps(v) {
    if (v.destroyed || v.towCarrier) return;
    const c = Math.cos(v.angle), s = Math.sin(v.angle);
    const l = v.len * 0.43, w = v.wid * 0.46;
    for (const end of [-1, 1]) {
      const x = v.x + end * c * l, y = v.y + end * s * l;
      this.lights.fillCircle(x - s * w, y + c * w, 2.2).fillCircle(x + s * w, y - c * w, 2.2);
    }
  }

  destroy() { this.lights.destroy(); }
}
