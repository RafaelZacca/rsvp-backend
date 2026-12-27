// Reads the block-style YAML that the Hasura CLI writes for table metadata: nested mappings,
// sequences (including sequences of mappings), plain or quoted scalars, `#` comments, and
// `{}` / `[]`. Anything else (flow collections with content, nested sequences on one line,
// anchors, aliases, tags, block scalars, escapes in double quotes, quoted or complex keys) throws,
// so a test built on it fails loudly instead of passing on a file it misread.

export type YamlValue = string | boolean | null | YamlValue[] | { [key: string]: YamlValue };

type Line = { indent: number; text: string; number: number };

export function parseBlockYaml(source: string): YamlValue {
  const lines: Line[] = [];
  source.split(/\r?\n/).forEach((raw, index) => {
    if (/\t/.test(raw.match(/^\s*/)![0])) throw new Error(`line ${index + 1}: tab indentation`);
    const text = raw.trim();
    if (text === '' || text.startsWith('#') || text === '---') return;
    lines.push({ indent: raw.length - raw.trimStart().length, text, number: index + 1 });
  });
  if (lines.length === 0) return null;
  const [value, next] = parseNode(lines, 0, lines[0].indent);
  if (next !== lines.length) throw new Error(`line ${lines[next].number}: unexpected content`);
  return value;
}

const isSequenceItem = (text: string) => text === '-' || text.startsWith('- ');

// An inline value that is only a comment (`key: # note`, `- # note`) counts as no value.
const isComment = (text: string) => text.startsWith('#');

function parseNode(lines: Line[], i: number, indent: number): [YamlValue, number] {
  return isSequenceItem(lines[i].text)
    ? parseSequence(lines, i, indent)
    : parseMapping(lines, i, indent);
}

function parseSequence(lines: Line[], i: number, indent: number): [YamlValue[], number] {
  const items: YamlValue[] = [];
  while (i < lines.length && lines[i].indent === indent && isSequenceItem(lines[i].text)) {
    const rest = lines[i].text.slice(1).trimStart();
    if (isSequenceItem(rest)) {
      throw new Error(`line ${lines[i].number}: unsupported nested sequence "${rest}"`);
    }
    if (rest === '' || isComment(rest)) {
      if (i + 1 >= lines.length || lines[i + 1].indent <= indent) {
        items.push(null);
        i += 1;
      } else {
        const [value, next] = parseNode(lines, i + 1, lines[i + 1].indent);
        items.push(value);
        i = next;
      }
    } else if (/^[^'"{[][^:]*:(\s|$)/.test(rest)) {
      // "- key: value" starts a mapping whose keys line up with "key".
      const itemIndent = indent + (lines[i].text.length - rest.length);
      lines[i] = { ...lines[i], indent: itemIndent, text: rest };
      const [value, next] = parseMapping(lines, i, itemIndent);
      items.push(value);
      i = next;
    } else {
      items.push(parseScalar(rest, lines[i].number));
      i += 1;
    }
  }
  return [items, i];
}

function parseMapping(lines: Line[], i: number, indent: number): [YamlValue, number] {
  const map: { [key: string]: YamlValue } = {};
  while (i < lines.length && lines[i].indent >= indent) {
    const line = lines[i];
    if (line.indent > indent) throw new Error(`line ${line.number}: unexpected indentation`);
    if (isSequenceItem(line.text)) break;
    const match = line.text.match(/^([^'"{[#][^:]*):(?:\s+(.*))?$/);
    if (!match) throw new Error(`line ${line.number}: expected "key: value"`);
    const key = match[1].trim();
    if (/^[&*!?|>%@`]/.test(key)) throw new Error(`line ${line.number}: unsupported key "${key}"`);
    if (key in map) throw new Error(`line ${line.number}: duplicate key "${key}"`);
    i += 1;
    if (match[2] !== undefined && !isComment(match[2])) {
      map[key] = parseScalar(match[2], line.number);
    } else if (i < lines.length && lines[i].indent > indent) {
      [map[key], i] = parseNode(lines, i, lines[i].indent);
    } else if (i < lines.length && lines[i].indent === indent && isSequenceItem(lines[i].text)) {
      // A sequence may sit at the same indentation as its key.
      [map[key], i] = parseSequence(lines, i, indent);
    } else {
      map[key] = null;
    }
  }
  return [map, i];
}

function parseScalar(text: string, lineNumber: number): YamlValue {
  if (text.startsWith('"') || text.startsWith("'")) return parseQuoted(text, lineNumber);
  const value = text.replace(/\s+#.*$/, '').trim();
  if (value === '{}') return {};
  if (value === '[]') return [];
  if (/^[{[&*!|>@`%?]/.test(value)) {
    throw new Error(`line ${lineNumber}: unsupported YAML "${value}"`);
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  return value;
}

// A quoted scalar ends at its closing quote; only a comment may follow it. In single quotes `''`
// stands for one quote. Backslash escapes in double quotes are not supported.
function parseQuoted(text: string, lineNumber: number): string {
  const quote = text[0];
  let value = '';
  let end = 1;
  for (; end < text.length; end += 1) {
    const char = text[end];
    if (quote === '"' && char === '\\') {
      throw new Error(`line ${lineNumber}: unsupported escape in ${text}`);
    }
    if (char === quote) {
      if (quote === "'" && text[end + 1] === "'") {
        value += "'";
        end += 1;
        continue;
      }
      break;
    }
    value += char;
  }
  if (end >= text.length) throw new Error(`line ${lineNumber}: unterminated quote in ${text}`);
  const after = text.slice(end + 1);
  if (after.trim() !== '' && !/^\s+#/.test(after)) {
    throw new Error(`line ${lineNumber}: unexpected text after quoted value in ${text}`);
  }
  return value;
}
