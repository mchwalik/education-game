#!/usr/bin/env python3
"""Grafika funkcji 1024x500 (PNG bez alfy), kopia ikony 512 i kontrola wymiarów/alfy.
Wymaga zrzutów z make-screenshots.mjs (screenshots/02-czytanie.png). Uruchom: python3 docs/play-assets/make-assets.py"""
import shutil
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent
GREEN, CREAM, MINT = (47, 93, 80), (246, 244, 239), (230, 238, 233)
F = '/usr/share/fonts/opentype/inter/Inter-%s.otf'
font = lambda w, s: ImageFont.truetype(F % w, s)

S = 2  # supersampling
W, H = 1024 * S, 500 * S
img = Image.new('RGB', (W, H), GREEN)
d = ImageDraw.Draw(img)

# telefon z fragmentem ekranu Czytanie (po prawej, ucięty od dołu)
shot = Image.open(HERE / 'screenshots' / '02-czytanie.png').convert('RGB')
pw = 250 * S
ph = int(shot.height * pw / shot.width)
shot = shot.resize((pw, ph), Image.LANCZOS)
px, py = 690 * S, 52 * S
b = 8 * S
frame = Image.new('RGB', (pw + 2 * b, H - py + 2 * b), (28, 52, 45))
mask = Image.new('L', frame.size, 0)
ImageDraw.Draw(mask).rounded_rectangle((0, 0, frame.width - 1, frame.height + 60 * S), 34 * S, fill=255)
img.paste(frame, (px - b, py - b), mask)
smask = Image.new('L', (pw, H - py), 0)
ImageDraw.Draw(smask).rounded_rectangle((0, 0, pw - 1, H - py + 60 * S), 28 * S, fill=255)
img.paste(shot.crop((0, 0, pw, H - py)), (px, py), smask)

# teksty po lewej
x = 70 * S
d.text((x, 92 * S), 'Education game', font=font('Bold', 66 * S), fill=CREAM)
d.rounded_rectangle((x, 182 * S, x + 150 * S, 187 * S), 3 * S, fill=MINT)
for i, line in enumerate(['Czytaj klasykę po angielsku.', 'Ucz się słów w grach.', 'Także offline.']):
    d.text((x, (220 + i * 48) * S), line, font=font('Regular' if i < 2 else 'SemiBold', 31 * S), fill=MINT if i < 2 else CREAM)

out = img.resize((1024, 500), Image.LANCZOS)
out.save(HERE / 'feature-graphic-1024x500.png', optimize=True)
shutil.copyfile(HERE.parent.parent / 'apps/play/src/icons/icon-512.png', HERE / 'icon-512.png')

# kontrola
for p in sorted(HERE.glob('*.png')) + sorted((HERE / 'screenshots').glob('*.png')):
    im = Image.open(p)
    print(f'{p.relative_to(HERE)}: {im.size[0]}x{im.size[1]} {im.mode} {p.stat().st_size/1024:.0f} KB')
