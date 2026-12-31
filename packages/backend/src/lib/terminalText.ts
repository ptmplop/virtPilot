import { plainDashes } from './plainDashes.js';

// eslint-disable-next-line no-control-regex
const COLOUR = /\x1b\[[0-9;?]*[@-~]/g;

/** What a command printed, for where there is no terminal to make colours of its codes. Older ones print long dashes. */
export const terminalText = (text: string): string => plainDashes(text.replace(COLOUR, ''));

/** Hands on whole lines, so that nothing is taken apart in the middle of a code or a word. */
export function byLine(onText: (text: string) => void): (chunk: string) => void {
  let rest = '';
  return (chunk) => {
    rest += chunk;
    const end = rest.lastIndexOf('\n') + 1;
    if (end === 0) return;
    onText(terminalText(rest.slice(0, end)));
    rest = rest.slice(end);
  };
}
