/**
 * Random critical hits, as the game rolls them (CTFWeaponBase::CalcIsAttackCriticalHelper, CTFWeaponBaseMelee's, the crit bucket of
 * CBaseCombatWeapon): once an attack, a chance of TF_DAMAGE_CRIT_CHANCE (2%) for a gun, TF_DAMAGE_CRIT_CHANCE_MELEE (15%) for a melee
 * weapon, times the player's crit multiplier (up to four times with the damage he has done lately) and the weapon's mult_crit_chance; a rapid
 * fire weapon (UseRapidFireCrits) checks once a second and, when it crits, crits every shot for TF_DAMAGE_CRIT_DURATION_RAPID (2 s). Each
 * attack's damage goes into the weapon's bucket, a crit is paid from it (three times its damage, more as crits are asked for often), and none
 * is granted that the bucket cannot pay.
 */

const CRIT_CHANCE = 0.02;
const CRIT_CHANCE_RAPID = 0.02;
const CRIT_DURATION_RAPID = 2;
const CRIT_CHANCE_MELEE = 0.15;
const CRIT_MULTIPLIER = 3;
/** tf_weapon_criticals_bucket_cap, _bottom, _default. */
const BUCKET_CAP = 1000;
const BUCKET_BOTTOM = -250;
const BUCKET_DEFAULT = 300;
/** TF_DAMAGE_CRITMOD_MINTIME, _MAXTIME, _DAMAGE, _MAXMULT. */
const CRITMOD_MINTIME = 2;
const CRITMOD_MAXTIME = 20;
const CRITMOD_DAMAGE = 800;
const CRITMOD_MAXMULT = 6;

/** A weapon's own: its bucket, its checks and the crits asked of it, its stream of crits. */
class WeaponCrits {
  bucket = BUCKET_DEFAULT;
  checks = 0;
  seedRequests = 0;
  critUntil = -Infinity;
  lastRapidCheck = -Infinity;
  add(amount: number) {
    if (this.bucket < BUCKET_CAP) this.bucket = Math.min(BUCKET_CAP, this.bucket + amount);
  }
  /** IsAllowedToWithdrawFromCritBucket. */
  withdraw(damage: number, melee: boolean): boolean {
    this.seedRequests++;
    const ratio = this.seedRequests / Math.max(1, this.checks);
    const mult = melee ? 0.5 : 1 + ((Math.min(1, Math.max(0.1, ratio)) - 0.1) / 0.9) * 2;
    const cost = damage * CRIT_MULTIPLIER * mult;
    if (cost > this.bucket) return false;
    this.bucket = Math.max(BUCKET_BOTTOM, this.bucket - cost);
    return true;
  }
}

/** A player's random crits: his weapons' and the damage he has done (his crit multiplier). */
export class RandomCrits {
  private readonly weapons = new Map<number, WeaponCrits>();
  private damage: { at: number; amount: number }[] = [];

  /** The damage he did (CTFPlayerShared::RecordDamageEvent), at `now` (s). */
  dealt(amount: number, now: number) {
    this.damage.push({ at: now, amount });
    this.damage = this.damage.filter((d) => now - d.at <= 30);
  }

  /**
   * GetCritMult: 1, up to 4 with the damage done between 2 and 20 s ago (UpdateCritMult's multiplier of up to TF_DAMAGE_CRITMOD_MAXMULT at
   * 800, sent as 0..255 and read back as 1..4).
   */
  critMult(now: number): number {
    let total = 0;
    for (const d of this.damage) { const age = now - d.at; if (age >= CRITMOD_MINTIME && age <= CRITMOD_MAXTIME) total += d.amount; }
    const mult = 1 + (CRITMOD_MAXMULT - 1) * Math.min(1, total / CRITMOD_DAMAGE);
    return 1 + ((mult - 1) / (CRITMOD_MAXMULT - 1)) * 3;
  }

  /**
   * The attack of `weapon` at `now` (s): critical or not. `damage`: its damage (every bullet of it); `fireDelay`: the time between its shots.
   */
  roll(weapon: number, spec: { random: boolean; rapid: boolean; chance: number }, melee: boolean, damage: number, fireDelay: number, now: number): boolean {
    if (!spec.random) return false;
    let w = this.weapons.get(weapon);
    if (!w) this.weapons.set(weapon, (w = new WeaponCrits()));
    const rapid = spec.rapid && !melee;
    // (a stream of crits goes on for its time)
    if (rapid && w.critUntil > now) return true;
    w.add(damage);
    const mult = this.critMult(now);
    if (melee) {
      w.checks++;
      const chance = CRIT_CHANCE_MELEE * mult * spec.chance;
      return Math.random() < chance && w.withdraw(damage, true);
    }
    let chance: number;
    if (rapid) {
      // (one check a second: the chance of a stream starting such that, on the whole, CRIT_CHANCE_RAPID of the time is crits)
      if (now < w.lastRapidCheck + 1) return false;
      w.lastRapidCheck = now;
      const total = Math.min(0.99, Math.max(0.01, CRIT_CHANCE_RAPID * mult));
      const nonCrit = CRIT_DURATION_RAPID / total - CRIT_DURATION_RAPID;
      chance = (1 / nonCrit) * spec.chance;
    } else chance = CRIT_CHANCE * mult * spec.chance;
    w.checks++;
    if (!(Math.random() < chance)) return false;
    // (a stream pays for all of its shots at once: its damage over the 2 s, no more than the bucket can hold)
    let cost = damage;
    if (rapid) {
      cost *= CRIT_DURATION_RAPID / Math.max(1e-3, fireDelay);
      if (cost * CRIT_MULTIPLIER > BUCKET_CAP) cost = BUCKET_CAP / CRIT_MULTIPLIER;
    }
    if (!w.withdraw(cost, false)) return false;
    if (rapid) w.critUntil = now + CRIT_DURATION_RAPID;
    return true;
  }

  /** Whether a stream of crits is on for `weapon` at `now`. */
  streaming(weapon: number, now: number): boolean {
    return (this.weapons.get(weapon)?.critUntil ?? -Infinity) > now;
  }

  /** His damage forgotten (he spawned again). */
  forgetDamage() {
    this.damage = [];
  }
}
