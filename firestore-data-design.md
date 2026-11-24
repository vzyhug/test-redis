# Ranh giới dữ liệu Redis và Firestore

## Mục tiêu lưu trữ

Firestore chỉ giữ thông tin bền có ích sau khi phiên làm việc kết thúc: hồ sơ người dùng và số liệu tổng hợp xác thực. Redis giữ dữ liệu vận hành cần đọc/ghi nhanh, hết hạn hoặc có thể bị thu hồi. Không sao chép toàn bộ audit log và session từ Redis sang Firestore.

## Collection Firestore hiện được cập nhật

| Collection/document | Nội dung | Tần suất tăng document |
|---|---|---|
| users/{userId} | Hồ sơ cho phép lưu: username, display_name, email, role, status, các mốc tạo/cập nhật | Một document/user |
| user_auth_stats/{userId} | Login thành công/thất bại, thời điểm/loại hoạt động gần nhất | Một document/user |
| system_auth_stats/total | Bộ đếm tổng hệ thống, thời điểm/loại hoạt động gần nhất | Một document |
| auth_sync_checkpoints/{sourceId} | Vị trí worker đã áp dụng của mỗi Redis Stream | Một document/stream |

Các document trên được cập nhật lại, không tạo document mới theo từng thao tác. Mở system_auth_stats/total để xem hoạt động mới nhất toàn hệ thống; mở user_auth_stats/1001 để xem số liệu và hoạt động mới nhất của user 1001.

## Dữ liệu chỉ nằm trong Redis

- User credential và passwordHash bcrypt.
- Session đang hoạt động, TTL, chỉ mục session, session management IDs.
- Login lock và bộ đếm lỗi trong cửa sổ thời gian.
- Audit history chi tiết của login/logout/revoke/admin actions.
- Security alerts hiện tại, trạng thái đã xem/đã xử lý, danh sách thiết bị/IP đã biết.
- Security event streams và lịch sử xử lý cảnh báo.

Các key/session có TTL; audit và alert có retention theo cấu hình Redis. Redis là nơi tra cứu lịch sử chi tiết trong ứng dụng. Firestore không lưu cookie, raw session ID hoặc bản sao từng event.

## Đồng bộ thống kê

Worker đọc audit:auth:global và security:alerts:events. Với mỗi entry, một Firestore transaction:

1. Đọc checkpoint của stream.
2. Bỏ qua entry nếu stream ID đã được áp dụng.
3. Cập nhật bộ đếm login tương ứng (khi event là login thành công/thất bại).
4. Cập nhật last_activity_at, last_activity_type, last_activity_result trên stats toàn hệ thống và user (nếu xác định được user).
5. Ghi checkpoint mới trong cùng transaction.

Cập nhật thống kê và checkpoint nguyên tử giúp lần retry không đếm event đã commit lần thứ hai. Worker không tạo log document, receipt document hoặc session-history document.

Profile được ghi vào users/{userId} khi đăng nhập thành công; khi worker khởi động, profile hiện có trong Redis cũng được đồng bộ lại. Danh sách session/auth history của giao diện vẫn đọc Redis.

## Các collection cũ

Các phiên bản trước từng tạo activity_events, session_history, auth_event_receipts và latest_activity. Bản code hiện tại không cập nhật các collection này nữa. Tài liệu cũ vẫn tồn tại trong Firebase cho đến khi chủ project chủ động xóa chúng; việc cập nhật code không tự xóa dữ liệu cũ.

Trước khi xóa collection cũ, hãy xuất/backup nếu cần giữ lịch sử. Không xóa users, user_auth_stats, system_auth_stats hoặc auth_sync_checkpoints nếu muốn giữ profile, bộ đếm và tiến độ worker. Xóa nhầm checkpoint có thể khiến worker đọc lại những entry Redis còn retention.

## Giới hạn

- Firebase Console có thể mở trực tiếp system_auth_stats/total hoặc user_auth_stats/{userId} để tìm hoạt động mới nhất mà không dò log.
- Lịch sử chi tiết trên trang web, Security Center và CSV vẫn lấy từ Redis.
- Firestore aggregate có thể trễ theo poll interval của worker.
- Nếu worker dừng lâu hơn retention Redis hoặc Redis mất stream, event chưa áp dụng có thể không được cộng vào aggregate.
- Tổng login là số event được worker xử lý từ thời điểm checkpoint; việc seed/reset Redis không tự xóa hoặc hiệu chỉnh thống kê Firestore.

