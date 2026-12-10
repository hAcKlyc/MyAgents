import orbit from './orbit.webp';
import sprout from './sprout.webp';
import bolt from './bolt.webp';
import bubble from './bubble.webp';
import honey from './honey.webp';
import blush from './blush.webp';
import chess from './chess.webp';
import wave from './wave.webp';
import plum from './plum.webp';

const avatars = [orbit, sprout, bolt, bubble, honey, blush, chess, wave, plum] as const;

// Worker IDs are randomly assigned at creation and stay with the preset when it is edited.
// Keep the avatar order stable so existing Workers retain their portraits.
export function workerAvatarSrc(workerId: string): string {
  const seed = [...workerId].reduce((sum, character) => sum + character.charCodeAt(0), 0);
  return avatars[seed % avatars.length];
}
