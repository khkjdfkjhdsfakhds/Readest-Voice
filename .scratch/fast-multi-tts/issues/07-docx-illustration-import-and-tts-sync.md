# 07: Real DOCX Illustrated Book Import & TTS Sync Verification

**What to build:** Verify and harden Word (`.docx`) import with embedded illustrations through the real (non-mocked) Mammoth → EPUB pipeline so imported Word files retain their images, reopen cleanly after app restarts, and maintain accurate sentence order and TTS highlighting before and after embedded illustrations.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A real `.docx` test fixture containing Chinese paragraphs before and after an embedded raster image converts through the real (non-mocked) Mammoth → EPUB pipeline into a valid EPUB containing the image asset and intact paragraph sequence.
- [ ] Converted `.docx` books persist cleanly in storage and reload with images and text intact after simulated reopen/restart.
- [ ] Any bugs uncovered in Mammoth image extraction, HTML/XHTML sanitization, or TTS sentence segmentation around inline/block images are fixed with regression tests.
- [ ] Automated tests verify text ordering, image resource presence inside the generated EPUB archive, and clean TTS mark extraction across paragraphs before and after the image.
