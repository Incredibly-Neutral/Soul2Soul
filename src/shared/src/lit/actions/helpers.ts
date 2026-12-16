/**
 * The build already minifies the action with esbuild; this only trims the
 * result. It must not rewrite newlines or whitespace runs: the minifier turns
 * a string escape like `'\n'` into a template literal holding a real newline,
 * and collapsing those to spaces changes what the action hashes ("\r\n" became
 * a space instead of a newline for extractHashableHtml).
 */
export const compactAction = (code: string): string => code.trim();
