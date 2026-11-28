// Careers manager: courier, taxi, bus and tow driver. OWNER: JOBS specialist.
//
// Public API (ctx.systems.missions.careers), used by scenes/JobAppScene.js:
//   courier.offers [{ id, from:{name,x,y}, to:{name,street,x,y}, item, size, fragile, metres, reward, life }], courier.rating (1..5),
//     courier.accept(id) -> { ok, reason? }, courier.decline(id), courier.pickupMetres(offer)
//   taxi.signed, taxi.signUp(), taxi.startShift() -> { ok, reason? }, taxi.endShift(), taxi.shift (or null)
//   bus.signed,  bus.signUp(), bus.routes(), bus.startShift(routeIdx) -> { ok, reason? }, bus.endShift(), bus.shift (or null), bus.aheadBehind()
//   tow.startShift(), tow.endShift(), tow.shift, tow.depot
//   abortShift(reason, vehicle?) -> bool (ends a shift using this vehicle, or any shift if omitted)
//   levelInfo(career) -> { level, xp, base, next, frac };  shiftActive();  summary()
// State: state.jobs = { courier: { xp, rating, scores, decisions, done, failed, declined, earned },
//                       taxi: { signed, xp, shifts, fares, earned, best }, bus: { signed, xp, shifts, stops, earned, punctual } } (saved).
// Events: JOBS_EV.* in systems/missions/events.js.
import { listen, EV } from '../../../core/events.js';
import { ensureJobsState, levelInfo } from './shared.js';
import { POLICE_EV } from '../../police/tuning.js';
import { Courier } from './courier.js';
import { Taxi } from './taxi.js';
import { TowCareer } from './tow.js';
import { BusCareer } from './bus.js';

export class Careers {
  constructor(missions) {
    this.missions = missions;
    this.ctx = missions.ctx;
    ensureJobsState(this.ctx.state);
    this.courier = new Courier(this);
    this.taxi = new Taxi(this);
    this.bus = new BusCareer(this);
    this.tow = new TowCareer(this);
    listen(this.ctx.scene, POLICE_EV.TICKET, () => {
      const j = this.missions.jobOfCareer('taxi');
      if (j?.passenger && j.loaded) j.ticketed = true; // a fine in front of the passenger cuts the tip
    });
    listen(this.ctx.scene, EV.VEHICLE_DAMAGED, ({ vehicle, amount }) => {
      if (vehicle === this.ctx.player.vehicle) for (const j of this.missions.jobs) if (j.career === 'courier' && j.loaded) j.dmgTaken = (j.dmgTaken || 0) + amount;
      if (this.bus.shift && vehicle === this.bus.shift.vehicle) this.bus.onDamaged(amount);
    });
  }

  levelInfo(career) { return levelInfo(this.ctx.state, career); }
  /** End the running shift, optionally only when it uses the specified vehicle. */
  abortShift(reason = 'shift ended', vehicle = null) {
    if (this.taxi.shift && (!vehicle || this.taxi.shift.vehicle === vehicle)) { this.taxi._finish(false, reason); return true; }
    if (this.bus.shift && (!vehicle || this.bus.shift.vehicle === vehicle)) { this.bus._finish(false, reason); return true; }
    if (this.tow.shift && (!vehicle || this.tow.shift.vehicle === vehicle)) { this.tow.finish(false, reason); return true; }
    return false;
  }
  shiftActive() { return !!(this.taxi.shift || this.bus.shift || this.tow.shift); }
  summary() { return { ...this.ctx.state.jobs, shift: this.taxi.shift || this.bus.shift || this.tow.shift || null }; }

  update(dt, time) {
    this.courier.update(dt);
    this.taxi.update(dt, time);
    this.bus.update(dt, time);
    this.tow.update(dt);
  }

  /** MissionSystem calls this when any job ended (success or failure). info: { frac, integ, payout, base, tip, reason }. */
  onJobEnd(j, ok, info) {
    this.courier.onJobEnd(j, ok, info);
    this.taxi.onJobEnd(j, ok, info);
    if (!ok && j.shift && j.career === 'tow') this.tow.finish(false, info?.reason, true);
    if (!ok && j.shift && j.career === 'bus') this.bus.externalEnd(info?.reason || 'shift failed');
  }

  targetPoint() { return this.taxi.targetPoint(); }
  draw(markers, time) { this.taxi.draw(markers, time); }
  destroy() {}
}
