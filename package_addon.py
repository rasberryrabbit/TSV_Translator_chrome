#!/usr/bin/env python3
"""Package the Chrome extension into a distributable zip.

- Normalizes every text file in the addon source to CRLF line endings
  (matches the convention of the published 0.2.x zips).
- Zips the addon folder into <output>.
- Verifies the zip: manifest version, _locales presence, and that every
  text file in the zip matches the source modulo line endings.
"""
import glob
import os
import sys
import zipfile

SRC = '/home/z/my-project/addon_src/GoogleTranslateTSV'
TEXT_EXT = ('.js', '.md', '.json', '.html', '.css')


def normalize_crlf(root):
    for path in sorted(glob.glob(os.path.join(root, '**', '*'), recursive=True)):
        if not os.path.isfile(path) or not path.endswith(TEXT_EXT):
            continue
        data = open(path, 'rb').read()
        fixed = data.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
        if fixed != data:
            open(path, 'wb').write(fixed)


def main(output):
    normalize_crlf(SRC)
    if os.path.exists(output):
        os.remove(output)
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(glob.glob(os.path.join(SRC, '**', '*'), recursive=True)):
            if not os.path.isfile(path):
                continue
            arcname = os.path.join('GoogleTranslateTSV', os.path.relpath(path, SRC))
            zf.write(path, arcname)

    with zipfile.ZipFile(output) as zf:
        names = zf.namelist()
        manifest = zf.read('GoogleTranslateTSV/manifest.json').decode('utf-8')
        version = __import__('re').search(r'"version":\s*"([^"]+)"', manifest).group(1)
        print('version:', version)
        locales = sorted(n for n in names if n.startswith('GoogleTranslateTSV/_locales/'))
        print('_locales files:')
        for n in locales:
            print(' ', n)
        assert len(locales) == 2, 'expected en + ko messages.json'
        for n in names:
            if n.endswith(TEXT_EXT):
                src = os.path.join(SRC, os.path.relpath(n, 'GoogleTranslateTSV'))
                expected = open(src, 'rb').read()
                got = zf.read(n)
                assert got == expected, f'zip mismatch: {n}'
        print('zip entries:', len(names))
        print('VERIFY OK')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else
         '/home/z/my-project/download/GoogleTranslateFileTranslator-0.3.0.zip')
