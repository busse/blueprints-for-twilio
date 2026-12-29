// How the calls read out the number to call back. The Worker only places
// calls, so the number it calls from may not answer. The number to call back
// is a setting of its own (callBackNumberOf in ports.ts).

/**
 * A number as a voice should read it: one digit at a time, with a pause
 * between groups. A US or Canadian number is read without its country code.
 * Any other is read in threes after "plus", whatever its country code's length.
 */
export const spokenNumber = (number: string): string => {
  const northAmerican = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(number);
  const groups = northAmerican ? northAmerican.slice(1) : (number.slice(1).match(/\d{1,3}/g) ?? []);
  const digits = groups.map((group) => [...group].join(" ")).join(", ");
  return northAmerican ? digits : `plus ${digits}`;
};
