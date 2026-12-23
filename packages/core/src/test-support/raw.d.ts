/** Vite's `?raw` imports: the file's text. Used by tests to read fixtures without `node:fs`. */
declare module "*?raw" {
  const text: string;
  export default text;
}
