# Truyện AI V2.1 · Bản thử

Đọc 00_DOC_TRUOC_V2_1.md trong gói phát triển để xem hướng dẫn ảnh bìa và hồ sơ nhân vật. Tài liệu bên dưới mô tả phiên bản nền. Giọng cục bộ hiện dùng Điềm Đạm Medium.

# Truyện AI v2 (Web / PWA)

Bản nâng cấp **Đợt 1** tối ưu cho điện thoại **Redmi Note 11S 4G** (Chrome / Cốc Cốc Android) và máy tính, giữ nguyên bản gốc `E:\TruyenAI` để đối chiếu.

## Điểm mới chính ở bản v2

1. **Tách dữ liệu tăng tốc mở app (`catalog.json` + từng tệp chương)**
   - Thư mục `data/catalog.json` (~78 KB) chỉ chứa danh mục truyện và mã băm (`contentHash`, `updatedAt`, `version`) của 229 chương.
   - Mỗi bộ truyện có `data/novels/<id>/info.json` (bìa, phân loại, từ điển, trường chờ `illustrations` và `characters` cho các đợt sau) và `data/novels/<id>/chapters/<chap_id>.json`.
   - Khi đồng bộ từ GitHub/HTTPS, app chỉ tải `catalog.json` rồi tải đúng những chương mới hoặc có `contentHash` thay đổi — không tải lại toàn bộ thư viện.

2. **Bảo vệ bản dịch & dữ liệu cá nhân**
   - `IndexedDB` (`TruyenAIDB_v2`) tách riêng `novels`, `user_state`, `bookmarks`, `trash`, `epub_images`, `tts_audio`.
   - Nếu bạn đã tự sửa/dịch chương trên máy (`localEdited`) hoặc bản trên máy mới hơn, quá trình đồng bộ sẽ giữ bản trên máy và hiện thanh đối chiếu (`Giữ bản trên máy` / `Dùng bản GitHub`).
   - Script `tools/translate_sync.py` đọc ghi an toàn (báo lỗi và dừng nếu JSON hỏng, ghi tạm `.tmp` + sao lưu `.bak`, tự động chạy `tools/split_catalog.py`).

3. **Kệ sách & Tiện ích đọc thực dụng**
   - Kệ sách có ảnh bìa (tự chọn hoặc lấy từ EPUB), lọc theo trạng thái (`Đang đọc`, `Đọc sau`, `Hoàn thành`), thanh tiến độ, nút **Đọc tiếp** và **Nghe tiếp** riêng biệt.
   - Chạm vào một đoạn văn trong trình đọc để **Đánh dấu**, **Ghi chú**, hoặc **Nghe từ đoạn này**.
   - **Tìm kiếm toàn bộ truyện** theo tiêu đề hoặc nội dung đoạn văn.
   - **Thùng rác** khôi phục truyện hoặc chương xóa nhầm.

4. **Giọng đọc Điềm Đạm · Nam ấm & Giảm nóng máy**
   - Giữ duy nhất 1 giọng cục bộ miễn phí: **Điềm Đạm · Nam ấm** (`vi_VN-diemdam-medium.onnx`, kiểm tra SHA-256 trước khi dùng, tự dọn cache giọng cũ `vais1000` / `tram-vang`).
   - Giọng API Gemini (`Charon`, `Rasalgethi`) là tùy chọn phụ với **hạn mức ngày mặc định = 0** (chỉ phát lại clip đã lưu nếu chưa nâng hạn mức) và dừng ngay khi gặp HTTP 429/403.
   - **Tắt tạo trước chương sau mặc định** (`preGenerateNext: false`), chạy tối đa 1 worker, nút **Dừng tạo** hủy worker và giải phóng RAM thật sự, tự dọn cache âm thanh khi vượt **240 MB** hoặc quá **30 ngày**.
   - **Mini-player** giữ vị trí nghe khi chuyển sang Mục lục hoặc Kệ sách, có Chương trước/sau, Phát/Tạm dừng, tua `±15s`, tốc độ `0.7×–1.8×`, hẹn giờ tắt và nút tải tệp `.wav`.

5. **Sao lưu & Khôi phục toàn bộ**
   - Xuất/nhập tệp JSON gồm toàn bộ truyện nhập thủ công, bản dịch, tiến độ, bookmark, ghi chú, từ điển và ảnh bìa/EPUB (`epub_images`).
   - **Không bao giờ** xuất API key, GitHub token hay bộ nhớ tạm âm thanh vào tệp sao lưu.

## Cài đặt & Chạy thử trên máy tính

```bash
cd E:\TruyenAI_v2
python -m http.server 8080
```

Mở trình duyệt tại `http://127.0.0.1:8080`.

Để tách lại dữ liệu từ `data/library.json` (nếu chỉnh sửa thủ công):

```bash
python tools/split_catalog.py
```

## Lưu ý khi dùng trên Redmi Note 11S 4G (MIUI / HyperOS)

- Mở trang qua **HTTPS** (ví dụ GitHub Pages) để kích hoạt đầy đủ PWA (`sw.js`) và `MediaSession`.
- Sau khi giọng **Điềm Đạm** tạo xong chương (`Đã có âm thanh`), bạn có thể khóa màn hình để nghe.
- **Giới hạn kỹ thuật của trình duyệt web**:
  1. Trình duyệt không thể đọc cảm biến nhiệt độ CPU/pin của Android.
  2. Một số bản MIUI/HyperOS có thể hạn chế tiến trình web khi khóa màn hình lâu; nên đặt Chrome/Cốc Cốc ở chế độ pin **Không hạn chế** hoặc dùng nút `↓` trên Mini-player để tải `.wav` nghe bằng trình phát nhạc mặc định của máy.
