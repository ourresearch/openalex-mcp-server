/**
 * The one switch for 9 Feb 2027, when the API's default works list stops leaving out the expansion corpus (oxjob #1437).
 * true = one dataset: the instructions count every work, and lookups by id no longer ask for the rest of it. Flip it
 * after the API's WORKS_DEFAULT_CORPUS=all, or those lookups miss works; to undo, flip it back first.
 */
export const WORKS_MERGED: boolean = false;
