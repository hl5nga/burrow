/** One screen row as read from the terminal buffer. */
export interface Row {
  /** The whole row, padding included. */
  text: string;
  /** The terminal wrapped onto this row from the one above. */
  wrapped: boolean;
  /** Its last column holds a character. */
  full: boolean;
}

/** Characters a key, token or URL is made of. */
const TOKEN_CHAR = /[A-Za-z0-9_+/=.:@-]/;

/**
 * Rows back into the lines that were printed, so that a token broken at the
 * right edge is one piece again. tmux redraws don't always keep the wrap mark,
 * so a full row running into more token characters counts as wrapped too.
 */
export function joinWrapped(rows: Row[]): string {
  let out = "";
  rows.forEach((row, i) => {
    const next = rows[i + 1];
    const continues =
      !!next &&
      (next.wrapped ||
        (row.full && TOKEN_CHAR.test(row.text.slice(-1)) && TOKEN_CHAR.test(next.text.charAt(0))));
    out += continues ? row.text : row.text.trimEnd() + (next ? "\n" : "");
  });
  return out;
}
