"""
MakerNote 連写シーケンス番号抽出モジュール
標準EXIF SubSecTimeOriginal を出力しないメーカー（Sony・Fujifilm・Panasonic）向けに、
平文の MakerNote バイナリから連写シーケンス番号（burst_seq）を安全・高速に抽出する。
"""

import logging
import os
import struct
from pathlib import Path
from typing import Any, Dict, Optional, Tuple, Union

logger = logging.getLogger("photo_manager.makernote_seq")

_RAF_MAGIC = b"FUJIFILMCCD-RAW "
_SONY_HEADERS = (b"SONY DSC \x00\x00\x00", b"SONY CAM \x00\x00\x00")
_PANA_HEADER = b"Panasonic\x00\x00\x00"
_FUJI_HEADER = b"FUJIFILM"

_TAG_SONY_SEQ = 0xB04A
_TAG_FUJI_SEQ = 0x1101
_TAG_PANA_SEQ = 0x002B

_RAW_SIG_EXTS = {".arw", ".sr2", ".arq", ".raf", ".rw2", ".dng", ".raw", ".rwl"}


def _read_inline_int(typ: int, cnt: int, val_bytes: bytes, endian: str) -> Optional[int]:
    """IFDエントリの4バイトインライン領域から有効な整数値を読み取る"""
    if cnt != 1 or len(val_bytes) < 4:
        return None
    try:
        if typ == 3:
            val = struct.unpack(endian + "H", val_bytes[:2])[0]
        elif typ == 4:
            val = struct.unpack(endian + "I", val_bytes[:4])[0]
        elif typ == 8:
            val = struct.unpack(endian + "h", val_bytes[:2])[0]
        elif typ == 9:
            val = struct.unpack(endian + "i", val_bytes[:4])[0]
        else:
            return None
        if 1 <= val < 60000:
            return int(val)
    except Exception as e:
        logger.debug(f"MakerNote インライン整数解析スキップ: {e}")
    return None


def _scan_ifd_for_tag(
    buf: bytes,
    ifd_off: int,
    endian: str,
    target_tag: int,
) -> Optional[int]:
    """指定オフセットのIFDから目的タグのインライン整数値を抽出する"""
    if ifd_off < 0 or ifd_off + 2 > len(buf):
        return None
    try:
        num_entries = struct.unpack_from(endian + "H", buf, ifd_off)[0]
    except Exception:
        return None
    if not (1 <= num_entries <= 512):
        return None
    entries_end = ifd_off + 2 + num_entries * 12
    if entries_end > len(buf):
        return None
    for i in range(num_entries):
        pos = ifd_off + 2 + i * 12
        tag, typ, cnt = struct.unpack_from(endian + "HHI", buf, pos)
        if tag == target_tag:
            val = _read_inline_int(typ, cnt, buf[pos + 8:pos + 12], endian)
            if val is not None:
                return val
            return None
    return None


def _resolve_endian_and_scan(
    buf: bytes,
    ifd_off: int,
    preferred_endian: str,
    target_tag: int,
) -> Optional[int]:
    """エンディアン候補を検証しつつIFDを走査する"""
    if ifd_off < 0 or ifd_off + 2 > len(buf):
        return None
    order = [preferred_endian, ">" if preferred_endian == "<" else "<"]
    for end in order:
        if end not in ("<", ">"):
            continue
        num_entries = struct.unpack_from(end + "H", buf, ifd_off)[0]
        if 1 <= num_entries <= 512 and (ifd_off + 2 + num_entries * 12) <= len(buf):
            res = _scan_ifd_for_tag(buf, ifd_off, end, target_tag)
            if res is not None:
                return res
    return None


def extract_burst_seq_from_exif_or_bytes(
    make: Optional[str] = None,
    makernote_bytes: Optional[bytes] = None,
    endian: str = "<",
) -> Optional[int]:
    """
    メモリ上のカメラメーカー名と MakerNote バイト列 (0x927C) から連写シーケンス番号を抽出する。
    連写番号が見つかれば正の整数 (1..59999)、未対応または単写の場合は None を返す。
    """
    if not makernote_bytes or not isinstance(makernote_bytes, (bytes, bytearray)):
        return None
    buf = bytes(makernote_bytes)
    if len(buf) < 14:
        return None
    make_upper = str(make or "").replace("\x00", "").strip().upper()
    pref_endian = ">" if endian == ">" else "<"

    # 1. Sony ("SONY DSC \x00\x00\x00" / "SONY CAM \x00\x00\x00" または IFD直始まり)
    if buf.startswith(_SONY_HEADERS):
        return _resolve_endian_and_scan(buf, 12, pref_endian, _TAG_SONY_SEQ)
    if "SONY" in make_upper:
        return _resolve_endian_and_scan(buf, 0, pref_endian, _TAG_SONY_SEQ)

    # 2. Fujifilm ("FUJIFILM" + 4byte LE offset) -> 常に Little Endian
    if buf.startswith(_FUJI_HEADER) and len(buf) >= 14:
        ifd_off = struct.unpack_from("<I", buf, 8)[0]
        return _scan_ifd_for_tag(buf, ifd_off, "<", _TAG_FUJI_SEQ)
    if "FUJIFILM" in make_upper:
        return _scan_ifd_for_tag(buf, 0, "<", _TAG_FUJI_SEQ)

    # 3. Panasonic ("Panasonic\x00\x00\x00" + IFD) -> 常に Little Endian
    if buf.startswith(_PANA_HEADER):
        return _scan_ifd_for_tag(buf, 12, "<", _TAG_PANA_SEQ)
    if "PANASONIC" in make_upper:
        return _scan_ifd_for_tag(buf, 0, "<", _TAG_PANA_SEQ)

    return None


def _parse_tiff_makernote(tiff_buf: bytes) -> Optional[int]:
    """TIFFバイナリ先頭から IFD0 -> Make / ExifIFD -> MakerNote を辿り連写番号を抽出する"""
    if len(tiff_buf) < 16:
        return None
    head = tiff_buf[:4]
    if head in (b"II*\x00", b"IIU\x00", b"II\xbc\x01", b"IIRS"):
        endian = "<"
    elif head == b"MM\x00*":
        endian = ">"
    else:
        return None

    try:
        ifd0_off = struct.unpack_from(endian + "I", tiff_buf, 4)[0]
    except Exception:
        return None
    if ifd0_off < 8 or ifd0_off + 2 > len(tiff_buf):
        return None

    make_str = ""
    exif_ifd_off: Optional[int] = None
    makernote_direct: Optional[bytes] = None

    def _read_make(typ: int, cnt: int, val_bytes: bytes) -> str:
        if typ != 2 or cnt <= 0 or cnt > 128:
            return ""
        if cnt <= 4:
            raw_s = val_bytes[:cnt]
        else:
            str_off = struct.unpack(endian + "I", val_bytes)[0]
            if str_off < 0 or str_off + cnt > len(tiff_buf):
                return ""
            raw_s = tiff_buf[str_off:str_off + cnt]
        return raw_s.split(b"\x00", 1)[0].decode("ascii", errors="ignore").strip()

    try:
        cnt0 = struct.unpack_from(endian + "H", tiff_buf, ifd0_off)[0]
    except Exception:
        return None
    if not (1 <= cnt0 <= 512) or (ifd0_off + 2 + cnt0 * 12) > len(tiff_buf):
        return None

    for i in range(cnt0):
        pos = ifd0_off + 2 + i * 12
        tag, typ, cnt = struct.unpack_from(endian + "HHI", tiff_buf, pos)
        val_bytes = tiff_buf[pos + 8:pos + 12]
        if tag == 0x010F:
            make_str = _read_make(typ, cnt, val_bytes)
        elif tag == 0x8769 and cnt == 1 and typ in (3, 4):
            exif_ifd_off = struct.unpack(endian + ("H" if typ == 3 else "I"), val_bytes[:2 if typ == 3 else 4])[0]
        elif tag == 0x927C and cnt > 12:
            mn_off = struct.unpack(endian + "I", val_bytes)[0]
            if 0 <= mn_off and mn_off + cnt <= len(tiff_buf):
                makernote_direct = tiff_buf[mn_off:mn_off + cnt]

    if makernote_direct:
        seq = extract_burst_seq_from_exif_or_bytes(make_str, makernote_direct, endian=endian)
        if seq is not None:
            return seq

    if exif_ifd_off and 8 <= exif_ifd_off and exif_ifd_off + 2 <= len(tiff_buf):
        try:
            cnt_ex = struct.unpack_from(endian + "H", tiff_buf, exif_ifd_off)[0]
        except Exception:
            cnt_ex = 0
        if 1 <= cnt_ex <= 512 and (exif_ifd_off + 2 + cnt_ex * 12) <= len(tiff_buf):
            for i in range(cnt_ex):
                pos = exif_ifd_off + 2 + i * 12
                tag, typ, cnt = struct.unpack_from(endian + "HHI", tiff_buf, pos)
                if tag == 0x927C and cnt > 12:
                    mn_off = struct.unpack_from(endian + "I", tiff_buf, pos + 8)[0]
                    if 0 <= mn_off and mn_off + cnt <= len(tiff_buf):
                        seq = extract_burst_seq_from_exif_or_bytes(
                            make_str,
                            tiff_buf[mn_off:mn_off + cnt],
                            endian=endian,
                        )
                        if seq is not None:
                            return seq

    return None


def _scan_makernote_signatures(raw: bytes) -> Optional[int]:
    """TIFFポインタ解析で取れない場合、先頭バイナリからメーカー固有ヘッダを直接探索する"""
    for hdr in _SONY_HEADERS:
        idx = raw.find(hdr)
        if idx >= 0:
            tiff_pos = max(raw.rfind(b"II*\x00", 0, idx), raw.rfind(b"MM\x00*", 0, idx))
            end = ">" if (tiff_pos >= 0 and raw[tiff_pos:tiff_pos + 4] == b"MM\x00*") else "<"
            seq = _resolve_endian_and_scan(raw, idx + 12, end, _TAG_SONY_SEQ)
            if seq is not None:
                return seq

    idx_f = raw.find(_FUJI_HEADER)
    if idx_f >= 0 and idx_f + 14 <= len(raw) and not raw[idx_f:].startswith(_RAF_MAGIC):
        ifd_off = struct.unpack_from("<I", raw, idx_f + 8)[0]
        if 12 <= ifd_off < 4096:
            seq = _scan_ifd_for_tag(raw, idx_f + ifd_off, "<", _TAG_FUJI_SEQ)
            if seq is not None:
                return seq

    idx_p = raw.find(_PANA_HEADER)
    if idx_p >= 0:
        seq = _scan_ifd_for_tag(raw, idx_p + 12, "<", _TAG_PANA_SEQ)
        if seq is not None:
            return seq

    return None


def _parse_raw_bytes_makernote(raw: bytes) -> Optional[int]:
    """JPEG/TIFF/RAW 先頭バイナリから MakerNote 連写番号を抽出する"""
    if not raw or len(raw) < 16:
        return None
    if raw[:4] in (b"II*\x00", b"MM\x00*", b"IIU\x00", b"II\xbc\x01", b"IIRS"):
        seq = _parse_tiff_makernote(raw)
        if seq is not None:
            return seq
    exif_idx = raw.find(b"Exif\x00\x00")
    if exif_idx >= 0:
        seq = _parse_tiff_makernote(raw[exif_idx + 6:])
        if seq is not None:
            return seq
    return _scan_makernote_signatures(raw)


def _infer_exif_endian(exif: Any) -> str:
    """Pillow Exif オブジェクトから元のエンディアン（'<' または '>'）を推定する"""
    try:
        end_attr = getattr(exif, "endian", None)
        if end_attr in ("<", ">"):
            return end_attr
        info = getattr(exif, "_info", None)
        if info is not None and getattr(info, "endian", None) in ("<", ">"):
            return info.endian
    except Exception:
        pass
    return "<"


def extract_makernote_burst_seq(
    file_path: Union[str, Path],
    exif: Optional[Any] = None,
    exif_ifd: Optional[Dict[int, Any]] = None,
) -> int:
    """
    画像ファイルの MakerNote から連写シーケンス番号を抽出する。
    取得時は正の整数（>= 1）を返し、非連写・非対応・未記録時は探索済みセンチネル 0 を返す。
    既に読み込み済みの exif/exif_ifd に Exif や MakerNote が無い非RAW画像ではファイル再openを行わない。
    """
    p = Path(file_path)
    ext = p.suffix.lower()

    if exif is not None:
        make_val = exif.get(0x010F) if hasattr(exif, "get") else None
        mn_raw = None
        if isinstance(exif_ifd, dict):
            mn_raw = exif_ifd.get(0x927C)
        if mn_raw is None and hasattr(exif, "get"):
            mn_raw = exif.get(0x927C)
        if isinstance(mn_raw, (bytes, bytearray)) and len(mn_raw) >= 14:
            seq = extract_burst_seq_from_exif_or_bytes(
                make=str(make_val) if make_val else "",
                makernote_bytes=bytes(mn_raw),
                endian=_infer_exif_endian(exif),
            )
            if seq is not None:
                return seq
            return 0
        # 非RAW画像で Exif 自体は読めたが MakerNote が存在しない場合はファイル再openせず 0 を返す
        if ext not in _RAW_SIG_EXTS:
            return 0

    try:
        from .security import open_loome_decrypted_stream, read_loome_file_decrypted_bytes

        if ext == ".raf":
            with open_loome_decrypted_stream(p) as f:
                head = f.read(160)
                if head.startswith(_RAF_MAGIC) and len(head) >= 92:
                    jpeg_off, jpeg_len = struct.unpack_from(">II", head, 84)
                    if jpeg_off > 0 and jpeg_len > 32:
                        f.seek(jpeg_off)
                        raw = f.read(min(int(jpeg_len), 131072))
                        seq = _parse_raw_bytes_makernote(raw)
                        return int(seq) if seq is not None else 0

        raw = read_loome_file_decrypted_bytes(p, max_bytes=262144)
        seq = _parse_raw_bytes_makernote(raw)
        return int(seq) if seq is not None else 0
    except Exception as e:
        logger.debug(f"MakerNote 連写番号抽出スキップ ({file_path}): {e}")
        return 0
