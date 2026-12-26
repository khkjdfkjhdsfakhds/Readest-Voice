# 06: Resilient Legacy Chinese TXT Import (Both Small & >8 MiB Streaming Paths)

**What to build:** Harden legacy Chinese `.txt` import across BOTH the `<= 8 MiB` standard path and `> 8 MiB` streaming path so legacy GBK/GB18030 novels with old `\r` line endings, cross-chunk `\r\n`, and occasional corrupted bytes (such as stray `0xff`) import cleanly with accurate chapter/paragraph splitting and zero mojibake, without corrupting valid native UTF-8 `U+FFFD` or silently hiding genuinely unreadable files.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Both `<= 8 MiB` and `> 8 MiB` `.txt` import paths normalize `\r\n`, bare `\r`, cross-chunk `\r\n`, and trailing bare `\r` BEFORE chapter and paragraph splitting.
- [ ] Legacy GB18030 decoding accurately handles 4-byte GB18030 characters and selectively recovers stray corrupted bytes (such as `0xff` interspersed inside valid Chinese text) while recording an accurate, non-duplicated corrupted-byte count.
- [ ] Native valid UTF-8 files containing literal `U+FFFD` characters are preserved untouched, and genuinely undecodable/wrong-encoding inputs are never silently masked as empty or corrupted success.
- [ ] Automated unit tests cover exact size boundary fixtures at `8 MiB - 1` byte, exactly `8 MiB`, and `8 MiB + 1` byte, plus real legacy Chinese novel samples containing bare `\r` and stray `0xff` bytes.
