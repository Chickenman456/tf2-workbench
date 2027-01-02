import type { Actor } from "./actor";
import type { WeaponProfile } from "../api";

/** A medigun's numbers (see the weapon profile's healing). */
export type MedigunSpec = NonNullable<WeaponProfile["healing"]>;

/** weapon_medigun_charge_rate: seconds of healing to a full charge. */
const CHARGE_RATE = 40;
/** tf_invuln_time: how long an ubercharge lasts on a patient once the beam leaves him. */
const INVULN_TIME = 1;
/** tf_boost_drain_time: seconds for a full overheal to drain away. */
const BOOST_DRAIN_TIME = 15;
/** weapon_medigun_resist_num_chunks, weapon_vaccinator_resist_duration. */
const RESIST_CHUNKS = 4;
const RESIST_DURATION = 3;

/** What the medigun does to the scene: the characters' health, the charge's effects, its sounds and lines. */
export interface MedigunWorld {
  health(a: Actor): number;
  maxHealth(a: Actor): number;
  setHealth(a: Actor, value: number): void;
  /** When he was last hurt (s). */
  lastHurt(a: Actor): number;
  /** The charge's effect (0 the ubercharge, 1 crits) on a character, or off. */
  chargeEffect(a: Actor, type: number, on: boolean): void;
  sound(name: string): void;
  /** The healing sound looping while the beam is on (null: off, the detach sound playing). */
  healLoop(name: string | null): void;
  /** The full charge's hum and the effect at the muzzle (ManageChargeEffect). */
  charged(on: boolean): void;
  speak(a: Actor, concept: string): void;
}

/** GetMaxBuffedHealth: the max times the overheal, rounded down to 5, not under the max or the health he has. */
export function maxBuffed(max: number, health: number, overheal: number) {
  return Math.max(Math.floor((max * overheal) / 5) * 5, max, health);
}

/**
 * The characters' overheal draining (CTFPlayerShared::Heal's think): a character over his max health and not being healed loses the overheal
 * over tf_boost_drain_time (15 s, the medigun's mult_medigun_overheal_decay longer), a whole point at a time.
 */
export class Overheal {
  private readonly fraction = new Map<Actor, number>();
  private readonly decayMult = new Map<Actor, number>();
  private readonly bonus = new Map<Actor, number>();
  /** Those healed this frame (they do not drain). */
  readonly healed = new Set<Actor>();
  healedBy(a: Actor, spec: MedigunSpec) { this.healed.add(a); this.decayMult.set(a, spec.overhealDecay); this.bonus.set(a, spec.overheal); }
  step(dt: number, characters: Actor[], world: MedigunWorld) {
    for (const a of characters) {
      if (this.healed.has(a)) continue;
      const max = world.maxHealth(a), health = world.health(a);
      if (health <= max) { this.fraction.delete(a); continue; }
      const boost = maxBuffed(max, 0, this.bonus.get(a) ?? 1.5) - max;
      let f = (this.fraction.get(a) ?? 0) + (dt * boost) / (BOOST_DRAIN_TIME * (this.decayMult.get(a) ?? 1));
      const drain = Math.floor(f);
      if (drain > 0) { f -= drain; world.setHealth(a, Math.max(max, health - drain)); }
      this.fraction.set(a, f);
    }
    this.healed.clear();
  }
}

/**
 * A Medic's medigun (CWeaponMedigun, CTFPlayerShared::Heal): its patient healed at its rate, three times as fast once he has gone 10 to 15 s
 * unhurt (three times again under the Quick-Fix's megaheal), up to its overheal; its charge built while it heals (40 s to full, half as
 * fast on a patient at 95% of his overheal or more); the charge let out with the alt-fire once full (a Vaccinator chunk, a quarter, at a
 * time): the ubercharge or the crits on the Medic and his patient while it drains (8 s), the patient keeping an ubercharge 1 s after the
 * beam leaves him.
 */
export class Medigun {
  charge = 0;
  releasing = false;
  private patient: Actor | null = null;
  private readonly fraction = new Map<Actor, number>();
  /** The characters the charge's effect is on, and until when it stays on one the beam has left (Infinity: while it drains). */
  private readonly charged = new Map<Actor, number>();
  private chargedOn = false;
  private healSoundOn = false;
  private resistUntil = 0;

  /** GetMinChargeAmount: a full charge, or the Vaccinator's chunk. */
  private chunk(spec: MedigunSpec) { return spec.chargeType === 3 ? 1 / RESIST_CHUNKS : 1; }

  /** A frame of it: `patient` the one the beam is on (null: none), `medic` the Medic. */
  step(dt: number, now: number, spec: MedigunSpec, medic: Actor, patient: Actor | null, world: MedigunWorld, overheal: Overheal) {
    // (the healing sound while the beam is on; the detach sound as it goes: StopHealSound)
    const on = !!patient;
    if (on !== this.healSoundOn) { this.healSoundOn = on; world.healLoop(on ? spec.healSound : null); if (!on) world.sound(spec.detachSound); }
    if (patient !== this.patient) {
      if (patient) world.speak(medic, "TLK_MEDIC_STARTEDHEALING");
      this.patient = patient;
    }
    if (patient) {
      const max = world.maxHealth(patient), health = world.health(patient);
      const boostMax = maxBuffed(max, health, spec.overheal);
      // (faster healing out of combat: RemapValClamped( time since damage, 10, 15, 1, 3 ); the Quick-Fix's megaheal three times again)
      let scale = Math.min(3, Math.max(1, 1 + ((now - world.lastHurt(patient) - 10) / 5) * 2));
      if (this.releasing && spec.chargeType === 2) scale *= 3;
      let f = (this.fraction.get(patient) ?? 0) + dt * spec.rate * scale;
      const add = Math.floor(f);
      if (add > 0) {
        f -= add;
        const take = Math.max(0, Math.min(add, boostMax - health));
        if (take > 0) world.setHealth(patient, health + take);
      }
      this.fraction.set(patient, f);
      overheal.healedBy(patient, spec);
      // (the charge built while healing, not while it drains: half as fast on a patient at 95% of his overheal)
      if (!this.releasing) {
        let amount = dt / CHARGE_RATE;
        if (health >= Math.floor(boostMax * 0.95)) amount *= 0.5;
        if (health >= max) amount *= spec.overhealUberRate;
        amount *= spec.uberRate;
        const next = Math.min(1, this.charge + amount), min = this.chunk(spec);
        if (next >= min && this.charge < min) { world.speak(medic, "TLK_MEDIC_CHARGEREADY"); world.speak(patient, "TLK_HEALTARGET_CHARGEREADY"); }
        this.charge = next;
      }
    }
    // (the charge draining: DrainCharge, over uberTime; it stops when it runs out)
    if (this.releasing && spec.chargeType !== 3) {
      this.charge = Math.max(0, this.charge - dt / spec.uberTime);
      if (this.charge <= 0) this.stopRelease(spec, world);
    }
    if (spec.chargeType === 3 && this.releasing && now >= this.resistUntil) this.releasing = false;
    this.syncCharge(now, spec, medic, patient, world);
    const full = this.charge >= this.chunk(spec) || this.releasing;
    if (full !== this.chargedOn) { this.chargedOn = full; world.charged(full); }
  }

  /** The alt-fire (SecondaryAttack): the charge let out if it is full (a chunk for the Vaccinator); else the deny sound. */
  deploy(now: number, spec: MedigunSpec, medic: Actor, world: MedigunWorld): boolean {
    if (this.releasing) return false;
    const chunk = this.chunk(spec);
    if (this.charge < chunk) { world.sound("Player.DenyWeaponSelection"); return false; }
    if (spec.chargeType === 3) {
      // (a chunk's resist, 3 s: the passive and uber resists are not drawn here)
      this.charge -= chunk;
      this.resistUntil = now + RESIST_DURATION;
      world.sound("WeaponMedigun_Vaccinator.InvulnerableOn");
      this.releasing = true;
    } else {
      this.releasing = true;
      world.sound(spec.chargeType === 1 ? "TFPlayer.CritBoostOn" : spec.chargeType === 2 ? "TFPlayer.QuickFixInvulnerableOn" : "TFPlayer.InvulnerableOn");
    }
    world.speak(medic, "TLK_MEDIC_CHARGEDEPLOYED");
    if (this.patient) world.speak(this.patient, "TLK_HEALTARGET_CHARGEDEPLOYED");
    return true;
  }

  private stopRelease(spec: MedigunSpec, world: MedigunWorld) {
    this.releasing = false;
    world.sound(spec.chargeType === 1 ? "TFPlayer.CritBoostOff" : spec.chargeType === 2 ? "TFPlayer.MegaHealOff" : "TFPlayer.InvulnerableOff");
  }

  /**
   * The charge's effect (RecalculateChargeEffects): on the Medic and his patient while it drains; a patient the beam leaves keeps an
   * ubercharge tf_invuln_time longer, the crits none.
   */
  private syncCharge(now: number, spec: MedigunSpec, medic: Actor, patient: Actor | null, world: MedigunWorld) {
    const type = spec.chargeType;
    const drawn = this.releasing && (type === 0 || type === 1);
    const want = new Set<Actor>();
    if (drawn) { want.add(medic); if (patient) want.add(patient); }
    for (const a of want) { if (!this.charged.has(a)) world.chargeEffect(a, type, true); this.charged.set(a, Infinity); }
    for (const [a, until] of this.charged) {
      if (want.has(a)) continue;
      if (until === Infinity) { const tail = drawn && type === 0 ? INVULN_TIME : 0; this.charged.set(a, now + tail); }
      if ((this.charged.get(a) ?? 0) <= now) { world.chargeEffect(a, type, false); this.charged.delete(a); }
    }
  }

  /** All let go (the medigun put away, Play mode left): its effects off, its sounds stopped. */
  reset(world: MedigunWorld, spec: MedigunSpec | null) {
    for (const a of this.charged.keys()) world.chargeEffect(a, spec?.chargeType ?? 0, false);
    this.charged.clear();
    if (this.healSoundOn) { this.healSoundOn = false; world.healLoop(null); }
    if (this.chargedOn) { this.chargedOn = false; world.charged(false); }
    this.patient = null;
    this.releasing = false;
  }
}
