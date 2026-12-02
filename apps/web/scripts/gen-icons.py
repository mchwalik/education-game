"""Generuje zastępcze ikony PNG (jednolite tło + prosty znak) bez zależności zewnętrznych."""
import struct
import sys
import zlib
from pathlib import Path

BG = (0x1F, 0x3A, 0x5F)
FG = (0xF6, 0xF1, 0xE7)


def png(size: int, margin_ratio: float) -> bytes:
    m = int(size * margin_ratio)
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            # prosty znak: ramka-kwadrat w środku
            inner = m <= x < size - m and m <= y < size - m
            edge = inner and (x < m + size // 24 or x >= size - m - size // 24
                              or y < m + size // 24 or y >= size - m - size // 24)
            row += bytes(FG if edge else BG)
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
(out / "icon-192.png").write_bytes(png(192, 0.25))
(out / "icon-512.png").write_bytes(png(512, 0.25))
(out / "icon-maskable-512.png").write_bytes(png(512, 0.32))
