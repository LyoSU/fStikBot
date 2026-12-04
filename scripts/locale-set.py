#!/usr/bin/env python3
"""Set or delete keys in a locale YAML file without reformatting the rest.

Usage:
  python3 scripts/locale-set.py locales/uk.yaml changes.json

changes.json is an object: {"dotted.key.path": "new text" | null}. A string
sets the value (written as a block scalar when it has a newline, otherwise
quoted); null deletes the key with its whole subtree. A missing key is added
at the end of its parent mapping, which must exist. The file is re-parsed
afterwards and the script fails if any change did not land.
"""
import json
import sys

import yaml


def find_key(lines, path):
    """(start, end, indent) of the line range holding `path`, or None."""
    start, end, indent = 0, len(lines), -2
    for part in path:
        child_indent = None
        found = None
        i = start + (1 if indent >= 0 else 0)
        while i < end:
            line = lines[i]
            stripped = line.lstrip(' ')
            if not stripped.strip() or stripped.startswith('#'):
                i += 1
                continue
            ind = len(line) - len(stripped)
            if ind <= indent:
                break
            if child_indent is None:
                child_indent = ind
            if ind == child_indent:
                key = stripped.split(':', 1)[0].strip().strip('\'"')
                if key == part:
                    found = i
                    break
            i += 1
        if found is None:
            return None
        j = found + 1
        while j < end:
            line = lines[j]
            stripped = line.lstrip(' ')
            if stripped.strip() and not stripped.startswith('#') and len(line) - len(stripped) <= child_indent:
                break
            j += 1
        # trailing blank lines belong to whatever follows
        while j > found + 1 and not lines[j - 1].strip():
            j -= 1
        start, end, indent = found, j, child_indent
    return start, end, indent


def render(key, value, indent):
    pad = ' ' * indent
    if '\n' in value.rstrip('\n'):
        body = value if value.endswith('\n') else value + '\n'
        out = [f'{pad}{key}: |']
        for line in body.rstrip('\n').split('\n'):
            out.append(f'{pad}  {line}' if line else '')
        return out
    return [f'{pad}{key}: {json.dumps(value.rstrip(chr(10)), ensure_ascii=False)}']


def apply(text, changes):
    lines = text.split('\n')
    for dotted, value in changes.items():
        path = dotted.split('.')
        hit = find_key(lines, path)
        if value is None:
            if hit:
                del lines[hit[0]:hit[1]]
            continue
        if hit:
            start, end, indent = hit
            lines[start:end] = render(path[-1], value, indent)
            continue
        parent = find_key(lines, path[:-1])
        if not parent:
            raise SystemExit(f'parent of {dotted} not found')
        pstart, pend, pindent = parent
        lines[pend:pend] = render(path[-1], value, pindent + 2)
    return '\n'.join(lines)


def get(data, dotted):
    for part in dotted.split('.'):
        if not isinstance(data, dict) or part not in data:
            return None
        data = data[part]
    return data


def main():
    file, changes_file = sys.argv[1], sys.argv[2]
    changes = json.load(open(changes_file, encoding='utf-8'))
    text = apply(open(file, encoding='utf-8').read(), changes)
    data = yaml.load(text, Loader=yaml.BaseLoader)
    for dotted, value in changes.items():
        got = get(data, dotted)
        if value is None:
            assert got is None, f'{file}: {dotted} still present'
        else:
            assert got is not None and got.rstrip('\n') == value.rstrip('\n'), f'{file}: {dotted} = {got!r}'
    open(file, 'w', encoding='utf-8').write(text)
    print(f'{file}: {len(changes)} changes')


if __name__ == '__main__':
    main()
