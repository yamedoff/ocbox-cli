/** Two square eyes and a mouth, drawn in blocks. */
const JOY =
  '<path d="M110 156v-34h16v-17h34v17h16v34h-17v-32h-32v32z"/><path d="M222 156v-34h16v-17h34v17h16v34h-17v-32h-32v32z"/><path d="M107 196h186v34h-17v17h-17v17H141v-17h-17v-17h-17z"/>'
const CURIOUS =
  '<path d="M124 99h38v73h-38z"/><path d="M236 99h38v73h-38z"/><path d="M176 214h48v44h-48z"/>'

const STYLE =
  '*{box-sizing:border-box;margin:0}body{min-height:100vh;display:grid;place-content:center;justify-items:center;padding:32px 20px;background:#0c0c26;color:#fffaf0;font:400 19px/1.45 Geist,system-ui,sans-serif;text-align:center}.face{width:min(320px,70vw);fill:#ffd38f;filter:drop-shadow(0 0 3px #ff8525) drop-shadow(0 0 14px #ff751f)}h1{margin:20px 0 14px;font-size:clamp(48px,9vw,92px);font-weight:400;letter-spacing:-.06em;line-height:1}h1 i{color:#ff6a3d;font-style:normal}p{color:#d9d0ec;max-width:24em;text-wrap:balance}.mark{position:fixed;top:24px;left:24px;width:28px}'

const MARK =
  '<svg class="mark" viewBox="0 0 22 22" aria-label="opencloudbox" role="img"><path fill="#fffaf0" d="M22 14.2V8a8 8 0 0 0-8-8H8a8 8 0 0 0-8 8v6a8 8 0 0 0 8 8h6.2v-6H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v6.2z"/><path fill="#ff6a3d" d="M16 16h6v6h-6z"/></svg>'

const SAID = {
  in: {
    face: JOY,
    title: 'You’re in',
    text: 'Go back to your terminal. You can close this tab.',
  },
  refused: {
    face: CURIOUS,
    title: 'Not signed in',
    text: 'Nothing was connected. To try again, go back to your terminal.',
  },
  stranger: {
    face: CURIOUS,
    title: 'Not this one',
    text: 'This isn’t the sign in that ocbox is waiting for. To try again, go back to your terminal.',
  },
} as const

/** The page loads nothing: the program that serves it is about to stop. */
export const PAGE_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** What the browser shows when a sign in comes back to this computer. */
export function signInPage(outcome: keyof typeof SAID): string {
  const { face, title, text } = SAID[outcome]
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · opencloudbox</title><style>${STYLE}</style></head><body>${MARK}<svg class="face" viewBox="80 80 240 190" aria-hidden="true">${face}</svg><h1>${title}<i>.</i></h1><p>${text}</p></body></html>`
}
