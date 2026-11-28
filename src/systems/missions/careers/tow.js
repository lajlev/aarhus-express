// Legal SOS shift. MissionSystem owns the task and tracking, RoadsideSystem
// owns the disabled cars, and each completed tow pays through EconomySystem.
import { PX } from '../../../config.js';
import { bus, EV, pager } from '../../../core/events.js';
import { SOS } from '../../../data/roadside.js';
import { JOBS_EV, MISSION_EV } from '../events.js';
import { spawnJobVehicle } from './shared.js';

let nextShift = 1;

export class TowCareer {
  constructor(careers) {
    this.careers = careers;
    this.ctx = careers.ctx;
    this.stats = this.ctx.state.jobs.tow;
    this.shift = null;
  }

  get roadside() { return this.ctx.systems.roadside; }
  get depot() { return this.roadside?.depot; }

  startShift() {
    const { ctx } = this;
    const m = this.careers.missions;
    if (!this.depot) return { ok: false, reason: 'No SOS depot in this city' };
    if (this.careers.shiftActive()) return { ok: false, reason: 'You are already on a shift' };
    if (ctx.systems.police.isLicenceBanned()) return { ok: false, reason: 'Licence suspended: no driving trucks' };
    const can = m.canAccept({ kind: 'shift', career: 'tow' });
    if (!can.ok) return can;
    const spot = ctx.systems.traffic.findKerbSpotNear(this.depot.x, this.depot.y, 'towtruck');
    if (!spot) return { ok: false, reason: 'The depot bay is blocked. Try again shortly.' };
    const vehicle = spawnJobVehicle(ctx, 'towtruck', spot.x, spot.y, spot.a, 0xffffff);
    const depot = { x: spot.x, y: spot.y, name: this.depot.name, radius: SOS.depotRangeM * PX };
    const job = {
      id: `tow${nextShift++}`, kind: 'shift', career: 'tow', shift: true, short: 'SOS tow shift',
      title: SOS.name, contactName: SOS.name, legal: true, level: 1, stageIndex: 0, reward: SOS.pay,
      cargo: { size: 0, name: 'Disabled vehicle' },
      stages: Array.from({ length: 1 + 2 * SOS.towsPerShift }, () => ({})),
    };
    job.stages[0] = { ...depot, action: 'enter', name: `Tow truck at ${depot.name}`, vehicle };
    this.shift = { career: 'tow', job, vehicle, depot, tows: 0, pay: 0, target: null, retry: 0, dwell: 0, away: 0 };
    if (!m.startJob(job)) {
      ctx.removeVehicle(vehicle);
      this.shift = null;
      return { ok: false, reason: 'Cannot start this shift now' };
    }
    this.stats.shifts++;
    bus.emit(JOBS_EV.SHIFT_STARTED, { career: 'tow', shift: this.shift });
    return { ok: true };
  }

  endShift() { this.finish(false, 'shift ended by you'); }

  finish(ok, reason, external = false) {
    const s = this.shift;
    if (!s) return;
    this.shift = null;
    if (s.target) this.roadside.release(s.target);
    if (!s.vehicle.destroyed) this.ctx.removeVehicle(s.vehicle);
    if (!external) this.careers.missions.finishShift(s.job, { ok, payout: s.pay, reason, notes: `${s.tows} towed` });
    bus.emit(JOBS_EV.SHIFT_ENDED, { career: 'tow', ok, reason, pay: s.pay, shift: s });
  }

  dwellFrac() { return this.shift ? this.shift.dwell / SOS.hookSeconds : 0; }

  _stage(index, stage) {
    const s = this.shift;
    s.job.stages[index] = stage;
    s.dwell = 0;
    bus.emit(MISSION_EV.LOADING, { job: s.job, t: 0 });
    this.careers.missions.shiftStage(index, 'tow');
  }

  _assign() {
    const s = this.shift;
    s.target = this.roadside.claim(s.depot);
    const target = s.target;
    const idx = s.tows * 2 + 1;
    if (target) {
      const street = this.ctx.world.streetAt(target.x, target.y);
      this._stage(idx, { action: 'towHook', vehicle: target, name: street || 'Disabled car', radius: SOS.pickupRangeM * PX });
    } else if (s.job.stages[s.job.stageIndex]?.action !== 'towDispatch') {
      this._stage(idx, { action: 'towDispatch', name: 'Dispatch is looking for a customer' });
    }
    s.retry = 3;
  }

  update(dt) {
    const s = this.shift;
    if (!s) return;
    const { vehicle: v, job } = s;
    const stage = job.stages[job.stageIndex];
    const driving = this.ctx.player.vehicle === v;
    if (v.destroyed || !v.drivable) { this.finish(false, 'the tow truck was lost'); return; }
    if (v.state === 'burning') return;
    if (stage.action === 'enter') {
      if (driving) this._assign();
      return;
    }
    s.away = driving ? 0 : s.away + dt;
    if (s.away > 35) { this.finish(false, 'you left the truck'); return; }
    if (stage.action === 'towDispatch') {
      if ((s.retry -= dt) <= 0) this._assign();
      return;
    }
    if (s.target.destroyed) { this._assign(); return; }
    const point = stage.vehicle || stage;
    const inside = Math.hypot(v.x - point.x, v.y - point.y) <= stage.radius;
    if (!driving || !inside || v.speedMps >= SOS.stopSpeed) {
      if (s.dwell) {
        s.dwell = 0;
        bus.emit(MISSION_EV.LOADING, { job, t: 0 });
      }
      if (driving && inside) this.careers.missions._hint('Stop inside the marker to operate the flatbed');
      return;
    }
    s.dwell += dt;
    bus.emit(MISSION_EV.LOADING, { job, t: Math.min(1, this.dwellFrac()) });
    if (s.dwell < SOS.hookSeconds) return;
    if (stage.action === 'towHook') {
      this.roadside.load(s.target, v);
      this._stage(job.stageIndex + 1, { ...s.depot, action: 'towDrop' });
      return;
    }
    this.roadside.deliver(s.target);
    s.target = null;
    s.tows++;
    s.pay += SOS.pay;
    this.stats.tows++;
    this.stats.earned += SOS.pay;
    bus.emit(EV.REQUEST_PAY, { amount: SOS.pay, reason: 'roadside tow' });
    if (s.tows === SOS.towsPerShift) this.finish(true, 'completed');
    else {
      pager(`Tow ${s.tows}/${SOS.towsPerShift} delivered · ${SOS.pay} kr earned`, 'job', SOS.name);
      this._assign();
    }
  }
}
