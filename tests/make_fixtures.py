import zipfile, struct, base64, os
out = '/home/claude/fixtures'
os.makedirs(out, exist_ok=True)

# tiny valid PNG (red) and JPEG-ish bytes (header only is enough for sniffing)
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC')
PNG = PNG + b'\x00' * 200  # pad above the 100 byte floor
JPG = b'\xff\xd8\xff\xe0' + b'JFIF' + bytes(range(256)) + b'\xff\xd9'

words = ' '.join(['lorem ipsum dolor sit amet'] * 400)

def ch(n, body_extra):
    return f'''<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>
<h1>Chapter {n}</h1>
<p>Opening paragraph of chapter {n}. {words}</p>
{body_extra}
<p>Closing paragraph of chapter {n}. {words}</p></body></html>'''

with zipfile.ZipFile(f'{out}/test.epub', 'w') as z:
    z.writestr('mimetype', 'application/epub+zip', zipfile.ZIP_STORED)
    z.writestr('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>')
    z.writestr('OEBPS/content.opf', '''<package><metadata><dc:title>Img Book</dc:title><dc:creator>A. Writer</dc:creator><dc:language>en</dc:language><meta name="cover" content="cov"/></metadata>
<manifest><item id="cov" href="images/cover.png" media-type="image/png"/><item id="c0" href="cover.xhtml" media-type="application/xhtml+xml"/>
<item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="i1" href="images/fig1.jpg" media-type="image/jpeg"/><item id="i2" href="images/fig2.png" media-type="image/png"/></manifest>
<spine><itemref idref="c0"/><itemref idref="c1"/><itemref idref="c2"/></spine></package>''')
    z.writestr('OEBPS/images/cover.png', PNG)
    z.writestr('OEBPS/images/fig1.jpg', JPG)
    z.writestr('OEBPS/images/fig2.png', PNG)
    z.writestr('OEBPS/cover.xhtml', '<html><body><svg xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="images/cover.png" width="10" height="10"/></svg></body></html>')
    z.writestr('OEBPS/ch1.xhtml', ch(1, '<div><img src="images/fig1.jpg" alt="f"/></div><p>Text with inline <img src="images/fig2.png"/> picture in the middle.</p>'), zipfile.ZIP_DEFLATED)
    z.writestr('OEBPS/ch2.xhtml', ch(2, '<p><img src="../OEBPS/images/fig2.png"/></p>'), zipfile.ZIP_DEFLATED)

# ---- MOBI (uncompressed text, 2 image records) ----
html = ('<html><body><h1>Chapter 1</h1><p>' + words + '</p><img recindex="00001"/><p>after pic ' + words + '</p>'
        '<mbp:pagebreak/><h1>Chapter 2</h1><p>' + words + '</p><img recindex="00002"/><p>end ' + words + '</p></body></html>').encode('utf-8')
rec_text = [html[i:i + 4096] for i in range(0, len(html), 4096)]
n_text = len(rec_text)
first_image = n_text + 1
mobi_hdr_len = 232
r0 = bytearray(16 + mobi_hdr_len + 64)
struct.pack_into('>HHIHHHH', r0, 0, 1, 0, len(html), n_text, 4096, 0, 0)
r0[16:20] = b'MOBI'
struct.pack_into('>I', r0, 20, mobi_hdr_len)
struct.pack_into('>I', r0, 28, 65001)
struct.pack_into('>I', r0, 36, 6)
struct.pack_into('>I', r0, 108, first_image)
name = b'Mobi Img Book'
struct.pack_into('>II', r0, 84, 16 + mobi_hdr_len, len(name))
r0[16 + mobi_hdr_len:16 + mobi_hdr_len + len(name)] = name
records = [bytes(r0)] + rec_text + [PNG, JPG]
num = len(records)
off = 78 + num * 8 + 2
hdr = bytearray(78)
hdr[0:13] = b'Mobi Img Book'
hdr[60:68] = b'BOOKMOBI'
struct.pack_into('>H', hdr, 76, num)
table = b''
cur = off
for i, r in enumerate(records):
    table += struct.pack('>II', cur, 2 * i)
    cur += len(r)
open(f'{out}/test.mobi', 'wb').write(bytes(hdr) + table + b'\x00\x00' + b''.join(records))
print('fixtures ok')
