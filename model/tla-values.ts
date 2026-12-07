const WORD = /-?\w+/y;
const SPACE = /\s*/y;

export const parseValue = (text: string): unknown => {
  let at = 0;

  const skip = () => {
    SPACE.lastIndex = at;
    SPACE.exec(text);
    at = SPACE.lastIndex;
  };

  const take = (token: string) => {
    skip();
    if (!text.startsWith(token, at)) {
      return false;
    }
    at += token.length;
    return true;
  };

  const expect = (token: string) => {
    if (!take(token)) {
      throw new Error(`expected ${token} at ${String(at)}: ${text.slice(at, at + 40)}`);
    }
  };

  const word = () => {
    skip();
    WORD.lastIndex = at;
    const found = WORD.exec(text)?.[0];
    if (found === undefined) {
      throw new Error(`expected a value at ${String(at)}: ${text.slice(at, at + 40)}`);
    }
    at += found.length;
    return found;
  };

  const list = <T>(close: string, item: () => T): T[] => {
    const items: T[] = [];
    while (!take(close)) {
      if (items.length > 0) {
        expect(",");
      }
      items.push(item());
    }
    return items;
  };

  const field = (): [string, unknown] => {
    const key = word();
    expect("|->");
    return [key, value()];
  };

  const string = () => {
    const end = text.indexOf('"', at + 1);
    const found = text.slice(at + 1, end);
    at = end + 1;
    return found;
  };

  const scalar = (found: string) => {
    if (found === "TRUE" || found === "FALSE") {
      return found === "TRUE";
    }
    return Number(found);
  };

  const value = (): unknown => {
    if (take("<<")) {
      return list(">>", value);
    }
    if (take("{")) {
      return list("}", value);
    }
    if (take("[")) {
      return Object.fromEntries(list("]", field));
    }
    skip();
    return text[at] === '"' ? string() : scalar(word());
  };

  const result = value();
  skip();
  if (at !== text.length) {
    throw new Error(`trailing text: ${text.slice(at, at + 40)}`);
  }
  return result;
};
