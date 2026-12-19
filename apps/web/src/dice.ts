export interface Die {
  value: number;
  locked: boolean;
}

export const MAX_DICE = 9;

export function newDie(): Die {
  const byte = new Uint8Array(1);
  // 0 到 251 恰好分成 42 组，避免取余时偏向某个点数。
  do crypto.getRandomValues(byte); while (byte[0]! >= 252);
  return { value: byte[0]! % 6 + 1, locked: false };
}

export function rollDice(dice: Die[]): Die[] {
  return dice.map(die => die.locked ? die : newDie());
}

export function resizeDice(dice: Die[], delta: -1 | 1): Die[] {
  if (delta === 1) return dice.length < MAX_DICE ? [...dice, newDie()] : dice;
  const remove = dice.map(die => die.locked).lastIndexOf(false);
  if (dice.length <= 1 || remove === -1) return dice;
  return dice.filter((_, i) => i !== remove);
}

type Vector = { x: number; y: number; z: number };

export function motionVector(event: DeviceMotionEvent): Vector | undefined {
  for (const data of [event.acceleration, event.accelerationIncludingGravity]) {
    if (data && data.x != null && data.y != null && data.z != null) {
      return { x: data.x, y: data.y, z: data.z };
    }
  }
}

/** 在短时间内检测到两次明显加速度变化才算摇动。一次持续的摇动只触发一轮。 */
export function shakeDetector() {
  let previous: Vector | undefined;
  let lastPeak = -Infinity;
  let lastSample = -Infinity;
  let shaking = false;
  return (current: Vector, now: number): boolean => {
    if (now - lastSample < 45) return false;
    const before = previous;
    previous = current;
    lastSample = now;
    if (!before || Math.hypot(current.x - before.x, current.y - before.y, current.z - before.z) < 12) return false;
    const gap = now - lastPeak;
    lastPeak = now;
    if (gap > 450) {
      shaking = false;
      return false;
    }
    if (shaking) return false;
    shaking = true;
    return true;
  };
}
