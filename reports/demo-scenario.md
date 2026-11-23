# Kịch bản demo chi tiết Redis Session Manager

Tài liệu này hướng dẫn thao tác từng chức năng trên web và đối chiếu kết quả ở F12, Redis Insight, Firebase Console. Redis giữ trạng thái xác thực đang hoạt động; worker nền đồng bộ hồ sơ, event và lịch sử sang Firestore.

## 1. Tài khoản demo và chức năng

| Username | Mật khẩu | Vai trò | User ID |
|---|---|---|---|
| nguyenvana | 123456 | USER | 1001 |
| tranthib | 123456 | ADMIN | 1002 |

| Khu vực | Chức năng |
|---|---|
| Đăng nhập | Đăng nhập đúng/sai, khóa tạm sau 5 lần sai |
| USER Tổng quan | Xem phiên, TTL, số lần login; thu hồi một phiên; logout tất cả |
| USER Lịch sử | Lọc event, thời gian, phân trang |
| USER Trung tâm bảo mật | Xem/lọc alert, chi tiết, đánh dấu đã xem, xác nhận an toàn, thu hồi phiên liên quan |
| USER Báo cáo | Xuất lịch sử, cảnh báo, thống kê CSV |
| ADMIN Quản trị | Xem tổng quan, tìm user, xem/thu hồi phiên, đăng xuất tất cả phiên của user |
| ADMIN Lịch sử hệ thống | Xem audit toàn cục và lọc actor/target |
| ADMIN Trung tâm bảo mật | Theo dõi, xử lý alert toàn hệ thống |
| ADMIN Báo cáo | Xuất CSV theo user hoặc toàn hệ thống |

## 2. Chuẩn bị

Kiểm tra .env có cấu hình Redis/Firebase của máy. Ví dụ:

~~~env
PORT=3000
REDIS_URL=redis://127.0.0.1:6380
FIRESTORE_SYNC_ENABLED=true
FIREBASE_PROJECT_ID=<project-id>
AUTH_LOCK_SECONDS=10
~~~

AUTH_LOCK_SECONDS=10 chỉ để demo; ngưỡng sai là 5 lần, cửa sổ đếm mặc định 900 giây. Nếu bỏ AUTH_LOCK_SECONDS, thời gian khóa mặc định là 900 giây. Không chia sẻ .env hoặc credential.

1. Mở Docker Desktop và kiểm tra Redis container đang chạy, port host 6380 map tới 6379.
2. Có thể kiểm tra trong PowerShell:
   ~~~powershell
   docker ps
   docker exec <ten-container-redis> redis-cli PING
   ~~~
   Kết quả mong đợi là PONG.
3. Nếu Redis chưa có user mẫu, chạy npm run seed trước khi khởi động server. Không seed lại nếu dữ liệu user đã có.
4. Tại thư mục project chạy npm start. Chờ log Redis connected, Firestore sync enabled với đúng project, và server chạy port 3000.
5. Mở http://localhost:3000, F12 → Network → Preserve log → lọc Fetch/XHR.
6. Mở Redis Insight kết nối đúng Redis host/port; mở Firebase Console → Firestore → Data ở đúng project.
7. Có thể mở thêm cửa sổ ẩn danh để thử session thứ hai.
8. Nếu EADDRINUSE port 3000, dùng server đã chạy ở cửa sổ khác; không cần chạy bản thứ hai.

Không chia sẻ cookie hoặc HAR. Cookie sessionId là thông tin xác thực.

## 3. Nguyên tắc đọc kết quả

- F12 Network cho biết API, method, status và response.
- Redis Insight cho thấy trạng thái phiên, lock, audit và alert hiện tại.
- Firestore cập nhật bất đồng bộ: chờ vài giây rồi refresh.
- Backend kiểm tra phiên ở Redis. Firestore không quyết định phiên có còn hợp lệ hay không.
- Security Center giữ trạng thái alert hiện tại trong Redis. Firestore nhận security events vào activity_events; không có collection Firestore phản ánh trạng thái alert hiện tại.
- Cookie sessionId là HttpOnly. Thấy trong Application → Cookies nhưng không đọc được bằng document.cookie là bình thường.

### Các collection Firestore cần quan sát

| Collection/document | Mong đợi |
|---|---|
| users/1001, users/1002 | Profile allowlist, không có passwordHash |
| activity_events | Event auth/security đã đồng bộ |
| session_history | Lịch sử mở/kết thúc phiên bằng opaque reference |
| user_auth_stats/<user_id> | Thống kê xác thực từng user |
| system_auth_stats/total | Thống kê toàn hệ thống |
| auth_event_receipts | Receipt chống áp dụng event trùng khi retry |
| auth_sync_checkpoints | Cursor đã đồng bộ của từng stream |
| latest_activity/global, latest_activity/user_<userId> | Snapshot event mới nhất toàn hệ thống và theo user; document được cập nhật lại, không tăng theo số log |

Firestore không nhận password hash, cookie, Redis session ID thô hoặc management ID.

### Tìm log mới nhất ngay trong Firebase Console

Để xem dữ liệu đã có trước khi cập nhật code: vào Firestore Database → Data → **Query Builder**, chọn collection `activity_events`, đặt `Order by` là `occurred_at` theo thứ tự giảm dần (descending), đặt giới hạn 10 rồi chạy query. Nếu muốn chỉ xem một user, thêm điều kiện `user_id` bằng `1001` và giữ sắp xếp theo `occurred_at` giảm dần. Firestore Console có Query Builder; truy vấn Firestore hỗ trợ sắp xếp theo field và giới hạn số kết quả.

Sau khi cập nhật app và có event mới được đồng bộ, có thể mở thẳng `latest_activity/global` hoặc `latest_activity/user_1001`. Đây là snapshot mới nhất được ghi đè, còn lịch sử đầy đủ vẫn ở `activity_events`. Các document latest chỉ được tạo/cập nhật từ event mới sau khi chạy bản code này; dùng Query Builder để tra những event đã sync trước đó.

## 4. Redis keys thường dùng

| Key | Kiểm tra |
|---|---|
| user:1001, user:1002 | Hash user và passwordHash bcrypt |
| username:nguyenvana, username:tranthib | Mapping username sang user ID |
| session:<sessionId> | Hash của phiên sống, có TTL |
| user:sessions:<userId> | Set phiên hoạt động |
| user:sessions:order:<userId> | Sorted Set thứ tự phiên |
| login:count:<userId> | Bộ đếm login |
| auth:lock:<username> | Lock tạm và TTL |
| audit:auth:global | Stream audit toàn hệ thống |
| audit:auth:user:<userId> | Stream audit của user |
| security:alert:<alertId> | Hash trạng thái alert hiện tại |
| security:user:alerts:<userId> | Index alert của user |
| security:alerts:global | Index alert toàn cục |
| security:alerts:events | Stream event bảo mật để sync |
| security:alert:events:<alertId> | Lịch sử xử lý alert |
| security:known:devices:<userId> | Môi trường thiết bị đã biết |
| security:known:ips:<userId> | IP đã biết |

Key chỉ xuất hiện khi chức năng tương ứng tạo dữ liệu.

## 5. Demo đăng nhập thành công và dashboard USER

### Thao tác

1. Mở /login.html.
2. Nhập nguyenvana / 123456, bấm Đăng nhập.
3. Quan sát dashboard: tổng phiên hoạt động, số lần đăng nhập, giới hạn x/3, TTL hiện tại, IP, thiết bị.
4. Bấm Làm mới.
5. Xem hoạt động gần đây và bảng phiên.

### F12

- POST /api/login → 200, success true.
- GET /api/me → 200.
- GET /api/login-count, GET /api/sessions, GET /api/history?limit=5 → 200.
- Application → Cookies → localhost: cookie sessionId được tạo; không copy giá trị.

### Redis Insight

- Tìm session mới: hash tồn tại và TTL dương.
- SMEMBERS user:sessions:1001: có ID phiên.
- ZRANGE user:sessions:order:1001 0 -1 WITHSCORES: có phiên và timestamp.
- GET login:count:1001: tăng một.
- XREVRANGE audit:auth:global + - COUNT 10: có LOGIN_SUCCESS.
- XREVRANGE audit:auth:user:1001 + - COUNT 10: có event user.

### Firestore

Sau vài giây refresh Data:

- users/1001 có profile.
- activity_events có login_success, user_id 1001.
- session_history có session mới status open, created_at, expires_at.
- user_auth_stats/1001 và system_auth_stats/total tăng login_success_total.
- Receipt tồn tại và checkpoint của audit:auth:global tiến lên.
- Mở latest_activity/global và latest_activity/user_1001 để xem event vừa xử lý nhanh; hai document này được ghi đè khi có event mới hơn.

**Giải thích:** Redis cấp và kiểm tra phiên đang sống; worker đọc stream rồi ghi bản lưu dài hạn sang Firestore.

## 6. Kiểm tra session, sliding TTL và nhiều trình duyệt

1. Refresh dashboard hoặc bấm Làm mới.
2. Mở Network: GET /api/me và GET /api/sessions trả 200.
3. Trong Redis, session hash vẫn tồn tại và TTL được gia hạn khi có request đã xác thực.
4. Mở cửa sổ ẩn danh, login cùng user. Mỗi trình duyệt có cookie/session riêng.
5. Dashboard cho thấy số phiên và giới hạn tối đa 3.

Firestore không ghi một event cho mỗi lần refresh/heartbeat. last_seen_at của session_history hiện khởi tạo ở thời điểm tạo phiên, không phải heartbeat realtime.

## 7. Đăng nhập sai và khóa 10 giây

Thực hiện gần cuối vì phát sinh event lỗi trong dữ liệu demo.

1. Nhập username nguyenvana và mật khẩu sai 5 lần.
2. Thử đăng nhập tiếp khi đang bị khóa.
3. Đợi khoảng 10 giây rồi nhập lại mật khẩu đúng.

Kết quả mong đợi:

- F12: các lần sai trả 401; lúc bị khóa trả 429, header Retry-After gần 10. Không cấp cookie phiên mới.
- Redis: auth:lock:nguyenvana có TTL; audit:auth:global có LOGIN_FAILED/LOGIN_LOCKED; không có session mới do lần đăng nhập sai.
- Security Center có thể có alert LOGIN_LOCKOUT.
- Firestore sau sync: activity_events nhận login_failed/login_locked và thống kê thất bại tương ứng.
- Sau khi TTL hết, login đúng hoạt động lại.

## 8. Thu hồi một phiên USER

1. Tạo hai phiên nguyenvana bằng browser thường và ẩn danh.
2. Tại dashboard một browser, bấm Thu hồi ở phiên không phải phiên hiện tại, xác nhận.
3. Sang browser có phiên bị thu hồi và refresh.

Kiểm tra:

- F12: DELETE /api/sessions/<managementId> thành công; browser đích nhận 401 khi refresh.
- Redis: hash phiên bị xóa, ID mất khỏi Set và Sorted Set; audit có SESSION_REVOKED.
- Firestore: activity_events có session_revoked; session_history chuyển revoked và có ended_at.
- Phiên dùng để thao tác vẫn hoạt động nếu thu hồi phiên khác.

## 9. Logout tất cả thiết bị USER

1. Đăng nhập cùng user trên hai browser.
2. Trên một dashboard bấm Đăng xuất tất cả thiết bị và xác nhận.
3. Browser hiện tại về login; refresh browser còn lại.

Kiểm tra:

- F12: POST /api/logout-all thành công; cookie hiện tại bị xóa.
- Browser kia không còn xác thực, request trả 401.
- Redis: SCARD user:sessions:1001 trả 0; audit có LOGOUT_ALL.
- Firestore: activity_events có logout_all; các session_history open kết thúc sau khi worker sync.

## 10. Lịch sử hoạt động cá nhân USER

1. Mở menu Lịch sử hoạt động.
2. Chọn loại event (ví dụ LOGIN_SUCCESS), khoảng thời gian; bấm Áp dụng.
3. Bấm Làm mới hoặc Xem lịch sử cũ hơn.

Đối chiếu:

- F12: GET /api/history?... trả 200; xem eventType/from/to/limit và cursor khi phân trang.
- Web chỉ hiển thị lịch sử user đang đăng nhập.
- Redis source là audit:auth:user:1001.
- Firestore activity_events là bản lưu dài hạn; trang này hiện đọc Redis, không query Firestore.
- Dữ liệu cũ hơn retention Redis có thể không còn trong trang.

## 11. Trung tâm bảo mật USER

### Tạo alert

Đăng nhập USER để thiết lập baseline, sau đó login ở browser/thiết bị khác. Nếu không phát hiện thay đổi môi trường thì thử lockout ở mục 7. Alert môi trường phụ thuộc chữ ký thiết bị/IP, nên không phải lần nào cũng sinh alert.

### Lọc và xem chi tiết

1. Mở Trung tâm bảo mật.
2. Xem tổng cảnh báo, đang mở, mức cao, đã xử lý.
3. Lọc mức độ, trạng thái, loại, thời gian; bấm Áp dụng hoặc Làm mới.
4. Bấm Chi tiết trên một alert.

- F12: GET /api/security/overview, GET /api/security/alerts, GET /api/security/alerts/<alertId> trả 200.
- Redis: kiểm tra security:alert:<alertId>, security:user:alerts:1001 và index trạng thái.
- Firestore: không có trạng thái alert hiện tại; chỉ có security event được mirror trong activity_events.

### Đánh dấu đã xem

1. Trong chi tiết alert, bấm Đánh dấu đã xem.
2. F12: PATCH /api/security/alerts/<alertId>/read thành công.
3. Redis: readAt cập nhật; security:alerts:events và security:alert:events:<alertId> có event.
4. Firestore: sau sync, activity_events có event xử lý bảo mật.

### Xác nhận an toàn

1. Mở alert đang mở, bấm Xác nhận an toàn.
2. F12: PATCH /api/security/alerts/<alertId>/resolve thành công.
3. Redis: status thành RESOLVED_SAFE, chuyển từ index open sang resolved.
4. Firestore: security event được đồng bộ; checkpoint security stream tiến lên.

### Thu hồi phiên liên quan

1. Chỉ dùng alert có phiên còn hoạt động và có nút Thu hồi phiên liên quan.
2. Bấm nút và xác nhận.
3. F12: POST /api/security/alerts/<alertId>/revoke-session thành công.
4. Redis: phiên bị thu hồi, alert thành RESOLVED_REVOKED, audit/security streams có event.
5. Nếu thu hồi phiên hiện tại, cookie bị xóa và user về login; nếu là phiên khác, browser đó bị từ chối ở request tiếp theo.
6. Firestore: event và session history được đồng bộ khi có reference liên quan.

## 12. Báo cáo CSV USER

### Lịch sử

1. Vào Báo cáo & Xuất dữ liệu.
2. Chọn ngày bắt đầu/kết thúc và loại event.
3. Bấm Xuất lịch sử CSV.

F12 gọi GET /api/reports/history/export và tải file CSV.

### Cảnh báo

Chọn khoảng ngày, mức độ, trạng thái, loại alert rồi bấm Xuất cảnh báo CSV. F12 gọi GET /api/reports/security/export.

### Thống kê

Chọn khoảng ngày ở phần báo cáo thống kê, bấm Xuất thống kê CSV. F12 gọi GET /api/reports/summary/export.

Các export đọc Redis data còn trong retention, không query Firestore. Phạm vi xuất tối đa 30 ngày; kiểm tra file vừa tải và header/các dòng.

## 13. Quản trị ADMIN

Đăng xuất USER; login tranthib / 123456. Mở Người dùng & phiên.

### Tổng quan, tìm kiếm, phân trang

1. Quan sát tổng user, user có phiên, tổng phiên, phân bổ USER/ADMIN.
2. Tìm nguyenvana hoặc 1001; thử Làm mới và trang trước/sau.

- F12: GET /api/admin/overview và GET /api/admin/users?... trả 200.
- Redis: dữ liệu đọc từ user/session keys; kiểm tra user:1001 và user:sessions:1001.
- Firestore: users collection có profile, nhưng trang Admin hiện đọc Redis.

### Xem phiên user

1. Tại hàng nguyenvana bấm Xem phiên.
2. Quan sát thiết bị, IP, login time, TTL, trạng thái.

- F12: GET /api/admin/users/1001/sessions → 200.
- Redis: so sánh với session hashes và user:sessions:1001.

### Admin thu hồi một phiên

1. Bấm Thu hồi ở phiên của nguyenvana, xác nhận.
2. Browser của user bị thu hồi refresh.

- F12: DELETE /api/admin/users/1001/sessions/<managementId> thành công.
- Redis: session/index bị xóa; audit có ADMIN_SESSION_REVOKED.
- Firestore: activity event được sync, session_history chuyển revoked.
- Nếu Admin thu hồi phiên hiện tại của chính mình, Admin bị đăng xuất.

### Admin logout tất cả phiên user

1. Bấm Đăng xuất tất cả ở hàng nguyenvana, xác nhận.
2. Kiểm tra các browser của user đó bị mất phiên.

- F12: POST /api/admin/users/1001/logout-all thành công.
- Redis: hết phiên active; audit ADMIN_LOGOUT_ALL gồm số phiên bị thu hồi.
- Firestore: activity event, cập nhật session history/checkpoint sau worker.

## 14. Lịch sử hệ thống ADMIN

1. Mở Lịch sử hệ thống.
2. Lọc loại event, ngày giờ, user ID 1001; bấm Áp dụng.
3. Dùng phân trang để xem event cũ.

- F12: GET /api/admin/history?... → 200.
- Redis: nguồn audit:auth:global; có actor/target khi event chứa hai bên.
- Firestore: activity_events là bản dài hạn; UI hiện đọc Redis.
- Đăng nhập USER rồi thử mở /admin.html hoặc /admin-history.html: quyền bị từ chối/đưa về dashboard.

## 15. Trung tâm bảo mật ADMIN

1. Login tranthib, mở Trung tâm bảo mật.
2. Admin thấy cảnh báo toàn hệ thống và trường tìm tài khoản.
3. Tìm 1001/nguyenvana, lọc và mở chi tiết.
4. Thử Đánh dấu đã xem hoặc Xác nhận an toàn; có thể thu hồi phiên liên quan user.

- F12: GET /api/admin/security/overview, GET /api/admin/security/alerts, API chi tiết và PATCH/POST thao tác trả thành công.
- Redis: global alert hash/index/events; khi thu hồi kiểm tra session và audit.
- Firestore: activity_events nhận security events; Redis vẫn giữ trạng thái alert hiện tại.
- Gọi chức năng Admin bằng USER phải bị 403.

## 16. Báo cáo CSV ADMIN

1. Mở Báo cáo & Xuất dữ liệu với Admin.
2. Xuất lịch sử, cảnh báo hoặc thống kê.
3. Nhập user ID 1001 để xuất riêng user; để trống để xuất toàn hệ thống.
4. Mở CSV vừa tải.

F12 gọi một trong các endpoint:
- GET /api/admin/reports/history/export
- GET /api/admin/reports/security/export
- GET /api/admin/reports/summary/export

Các file được tạo từ Redis data còn lưu, không phải truy vấn Firestore.

## 17. Đăng xuất bình thường

1. Bấm biểu tượng đăng xuất ở thanh bên.
2. F12: POST /api/logout thành công, cookie bị xóa.
3. Redis: session hash bị xóa, ID bị gỡ khỏi Set/Sorted Set; stream có LOGOUT.
4. Firestore: activity_events nhận logout; session_history chuyển kết thúc sau worker.
5. Refresh dashboard: yêu cầu đăng nhập lại.

## 18. Lệnh đọc nhanh trong Redis Insight CLI

Kết nối đúng Redis của app. Các lệnh chỉ đọc:

~~~redis
PING
GET username:nguyenvana
HGETALL user:1001
SMEMBERS user:sessions:1001
SCARD user:sessions:1001
ZRANGE user:sessions:order:1001 0 -1 WITHSCORES
GET login:count:1001
TTL auth:lock:nguyenvana
XREVRANGE audit:auth:global + - COUNT 10
XREVRANGE audit:auth:user:1001 + - COUNT 10
ZRANGE security:user:alerts:1001 0 -1 WITHSCORES
ZRANGE security:alerts:global 0 -1 WITHSCORES
XREVRANGE security:alerts:events + - COUNT 10
~~~

TTL trả -2 nếu key không tồn tại, -1 nếu key không có TTL. Stream rỗng có thể do chưa tạo event. Không chạy FLUSHDB để dọn dữ liệu.

## 19. Checklist kết thúc

- [ ] USER login thành công, F12 200, Redis có phiên, Firestore có profile/event/session history.
- [ ] Refresh vẫn authenticated và TTL Redis còn.
- [ ] Logout/revoke làm phiên tương ứng mất hiệu lực.
- [ ] Logout-all làm các browser khác bị logout.
- [ ] Nếu thử sai, lock TTL hết và user login lại được.
- [ ] USER history lọc đúng; Admin xem được audit toàn hệ thống.
- [ ] Security Center thay đổi trạng thái alert trong Redis; event xuất hiện ở Firestore sau sync.
- [ ] Admin thu hồi phiên user thành công.
- [ ] Ba loại CSV tải xuống đúng.
- [ ] Không để lộ cookie, .env, credential JSON.

## 20. Xử lý lỗi và giới hạn

| Triệu chứng | Cách kiểm tra |
|---|---|
| ECONNREFUSED 127.0.0.1:6380 | Redis container/port mapping/REDIS_URL chưa đúng |
| EADDRINUSE :::3000 | Server khác đang chiếm port; dùng server đang chạy |
| Login đúng nhưng bị báo sai | Kiểm tra Redis URL và seed; user mẫu nguyenvana/123456 hoặc tranthib/123456 |
| 429 khi login | Có lock; xem TTL auth:lock:<username> và chờ hết hạn |
| Redis có event, Firestore chưa thấy | Kiểm tra FIRESTORE_SYNC_ENABLED, project ID, ADC/quyền, log worker/checkpoint; đợi vài giây và refresh |
| Không thấy Security alert | Login từ môi trường mới sau baseline hoặc tạo lockout; alert phụ thuộc điều kiện phát hiện |
| USER không vào được trang Admin | Dùng tranthib, tài khoản role ADMIN |

Firestore worker đọc Redis Streams, retry từ checkpoint khi ghi lỗi. Tuy nhiên stream Redis có retention mặc định khoảng 30 ngày; mất Redis hoặc worker dừng quá lâu có thể làm mất event chưa sync. Các trang history/security/admin và CSV đang đọc Redis, Firestore là bản lưu hồ sơ/event/session history/thống kê chứ không thay Redis làm query backend.

