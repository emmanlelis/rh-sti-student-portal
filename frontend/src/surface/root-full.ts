/**
 * The whole application, for the build the office runs.
 *
 * The student portal is a sibling of this file (`root-student.tsx`), and which one `main.tsx`
 * imports is decided by the bundler from the build mode - so the office's own screens only have to be
 * reachable through here. `App.tsx` is re-exported rather than moved because its route tree is what a
 * number of wiring tests read as text: those tests ask the office's application about the eleven
 * sections it carries, and an answer that came from a copy would not be about the same file.
 *
 * The default surface is this one. `npm run dev` and a plain `npm run build` both land here, so the
 * laptop's development pair keeps every screen it has always had.
 */
export { App } from '../App';
