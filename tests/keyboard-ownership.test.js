import test from 'node:test';
import assert from 'node:assert/strict';

import {
  claimKeyboard,
  releaseKeyboard,
  releaseKeyboardLater,
  gateKeysForEvent,
  unlockMouse,
  keyboardHeld,
} from '../app/keyboard-ownership.js';

/**
 * The keyboard lock and the mouse it was silently taking with it
 * (`docs/interface/clipboard-selection`).
 *
 * `screen.lockKeys` is one switch over two input channels — blessed's key dispatcher and
 * its mouse dispatcher both return early on it — so a modal that claimed the keyboard also
 * stopped every mouse report reaching any widget. That is what made the read-only viewer
 * uncopyable. These cases pin the narrow fix: the key lock still holds, and the mouse can
 * be handed back without giving up the claim.
 */

/** A screen stub with only the two facts the ledger reads. */
const fakeScreen = () => ({ lockKeys: false, on() {}, removeListener() {} });

test('a keyboard lease sets the lock, and releasing it restores the lock before it', () => {
  const screen = fakeScreen();
  const lease = claimKeyboard({ screen });
  assert.equal(screen.lockKeys, true);
  assert.equal(keyboardHeld(), true);

  releaseKeyboard(lease);
  assert.equal(screen.lockKeys, false, 'the lock it carried before is handed back');
  assert.equal(keyboardHeld(), false);
});

test('unlockMouse() clears the lock while the keyboard lease still stands', () => {
  const screen = fakeScreen();
  const lease = claimKeyboard({ screen });
  assert.equal(screen.lockKeys, true);

  assert.equal(unlockMouse({ screen }), true, 'the mouse is given back');
  assert.equal(screen.lockKeys, false, 'blessed no longer skips its mouse dispatch');
  assert.equal(keyboardHeld(), true, 'and the keyboard is still claimed');

  // Idempotent: a second ask is a no-op rather than a second change.
  assert.equal(unlockMouse({ screen }), false);

  releaseKeyboard(lease);
  assert.equal(screen.lockKeys, false);
});

test('unlockMouse() refuses a screen nobody has claimed, and a missing one', () => {
  const free = fakeScreen();
  assert.equal(unlockMouse({ screen: free }), false, 'no lease, nothing to relax');
  assert.equal(free.lockKeys, false, 'and it never raises the lock it was asked to clear');
  assert.equal(unlockMouse({ screen: null }), false);
  assert.equal(unlockMouse(), false);
});

test('unlockMouse() is scoped to the screen it is asked about', () => {
  const claimed = fakeScreen();
  const other = fakeScreen();
  other.lockKeys = true;
  const lease = claimKeyboard({ screen: claimed });

  assert.equal(unlockMouse({ screen: other }), false, 'no lease on that screen');
  assert.equal(other.lockKeys, true, 'so its lock is untouched');

  releaseKeyboard(lease);
});

/** The microtask boundary the deferred release and gate both land on. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

test('a key that closes a modal leaves the lock down, not raised by the gate', async () => {
  // The bug this pins: a key that closes a modal travels through the program's listeners
  // while the modal still holds its lease, so the host's pre-dispatch gate
  // (`gateKeysForEvent`) reads the lease's own `true` and schedules a restore of it. The
  // lease is then released on the same microtask turn — and the gate wrote the stale
  // `true` back, leaving the screen locked by a modal that was gone. The next keystroke
  // was swallowed by nobody. The restore is now the ledger's opinion at restore time.
  const screen = fakeScreen();
  const lease = claimKeyboard({ screen });
  assert.equal(screen.lockKeys, true, 'the modal owns the keyboard while it is open');

  // The order the two listeners run in on the closing key: the modal's own handler first
  // (it schedules the release), then the host's gate (it sees the modal still holds it).
  releaseKeyboardLater(lease);
  gateKeysForEvent({ screen });
  assert.equal(screen.lockKeys, true, 'the gate raises it for the duration of the event');

  await settled();
  assert.equal(keyboardHeld(), false, 'the lease is gone');
  assert.equal(screen.lockKeys, false, 'and the lock it carried before the modal is back');
});

test('the gate still restores a live lease lock, including a viewer modal\'s cleared one', async () => {
  // The other half of the same rule: while a lease is still held, what the gate read is
  // right and must come back — a viewer modal that handed the mouse back has a `false`
  // that the gate must not turn into a `true`.
  const screen = fakeScreen();
  const lease = claimKeyboard({ screen });
  unlockMouse({ screen });
  assert.equal(screen.lockKeys, false, 'the viewer modal gave the mouse back');

  gateKeysForEvent({ screen });
  assert.equal(screen.lockKeys, true, 'the key is gated for this one event');

  await settled();
  assert.equal(screen.lockKeys, false, 'and the modal\'s own mouse-free state returns');
  assert.equal(keyboardHeld(), true, 'the modal still owns the keyboard');

  releaseKeyboard(lease);
});

test('the gate on a screen nobody claimed restores the lock it found', async () => {
  const screen = fakeScreen();
  screen.lockKeys = true;
  gateKeysForEvent({ screen });
  await settled();
  assert.equal(screen.lockKeys, true, 'a lock the ledger never touched is left alone');

  assert.equal(gateKeysForEvent({ screen: null }), false);
  assert.equal(gateKeysForEvent(), false);
});