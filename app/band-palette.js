/**
 * The two **live** background bands around the sides of the dialogue
 * (`docs/interface/prose-bands`, `docs/interface/skins`).
 *
 * A leaf module on purpose (no imports): `app/prose-band.js` paints the band and sits
 * under both the theme and the transcript view, so the one object it reads must not drag
 * either of them in. `setTokens()` mutates the object **in place** — that, not a rebind, is
 * what lets a module that already imported the band see a skin's colour without a re-import.
 *
 * Both values are the **dark** form of their colour: a band sits *under* the foreground
 * palette, so a bright background would swallow the rows painted on it. The two must never
 * be equal, or the two sides of the dialogue become indistinguishable.
 */
export const PROSE_BACKGROUNDS = {
  /** the band behind the user's echoed prompt (`app/prose-band.js#bandColor`) */
  user: 'blue',
  /** the band behind the model's prose; the dark red, never the bright one */
  assistant: 'red',
};

/** The token name each role's band is persisted under (`utils/skins-store.js#PRESENTATION_KEYS`). */
export const BAND_TOKEN_OF = Object.freeze({ user: 'userBg', assistant: 'assistantBg' });

/** The role each band token moves, the other direction of `BAND_TOKEN_OF`. */
export const ROLE_OF_BAND_TOKEN = Object.freeze({ userBg: 'user', assistantBg: 'assistant' });
