// Module giao diện Giám sát An ninh đầy đủ 10 nhóm chức năng bảo mật
(function () {
    let securityLoaded = false;
    let cachedSecurityLogs = [];

    const INCIDENT_STEP_LABELS = {
        DETECTED: '1. Phát hiện ban đầu',
        ASSESSING: '2. Đánh giá tác động',
        CONTAINED: '3. Cách ly hệ thống',
        EVIDENCE: '4. Thu thập bằng chứng',
        RECOVERED: '5. Khôi phục dữ liệu',
        CLOSED: '6. Hoàn tất & Rút kinh nghiệm',
    };

    function esc(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function fmtTime(value) {
        if (!value) return '-';
        try {
            return new Date(value).toLocaleString('vi-VN');
        } catch {
            return String(value);
        }
    }

    function notify(msg, type = 'success') {
        if (typeof showToast === 'function') {
            showToast(msg, type);
        } else {
            alert(msg);
        }
    }

    function renderDependencyAudit(report) {
        const box = document.getElementById('secDepAuditResult');
        if (!box) return;
        if (!report) {
            box.innerHTML = '<div style="font-size:13px;color:var(--text-muted)">Bấm nút <strong>Quét lỗ hổng thư viện (npm audit)</strong> để kiểm tra phiên bản và CVE hiện tại.</div>';
            return;
        }
        const v = report.vulnerabilities || {};
        const total = Number(v.total || 0);
        const badge = total === 0
            ? '<span class="badge bg-success">0 lỗ hổng CVE (An toàn)</span>'
            : `<span class="badge bg-danger">${total} lỗ hổng (Critical: ${v.critical || 0}, High: ${v.high || 0})</span>`;

        const depsHtml = (report.dependencies || [])
            .map((d) => `<span class="badge bg-secondary me-1 mb-1">${esc(d.name)}@${esc(d.version)}</span>`)
            .join('');

        box.innerHTML = `
            <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
                <div style="font-size:13px">
                    Runtime: <code>Node ${esc(report.nodeVersion)}</code> |
                    Ứng dụng: <code>${esc(report.appName)} v${esc(report.appVersion)}</code> |
                    Số thư viện: <strong>${report.dependenciesCount || 0}</strong>
                </div>
                <div>${badge}</div>
            </div>
            <div class="mb-2">${depsHtml}</div>
            <div style="font-size:11px;color:var(--text-muted)">Quét lúc: ${esc(fmtTime(report.checkedAt))}</div>
        `;
    }

    async function loadSecurityOverview() {
        try {
            const data = await apiCall('/api/security/overview');
            if (!data) return;

            // 1. Self-Audit 10 tiêu chí (Tab 1)
            const audit = data.selfAudit;
            if (audit) {
                const scoreEl = document.getElementById('secAuditScoreText');
                const barEl = document.getElementById('secAuditProgressBar');
                const bodyEl = document.getElementById('secSelfAuditBody');

                if (scoreEl) scoreEl.textContent = `${audit.score}/${audit.maxScore} điểm (${audit.passCount} Đạt, ${audit.warnCount} Cảnh báo, ${audit.failCount} Lỗi)`;
                if (barEl) {
                    barEl.style.width = `${audit.score}%`;
                    barEl.className = `progress-bar ${audit.score >= 85 ? 'bg-success' : audit.score >= 60 ? 'bg-warning' : 'bg-danger'}`;
                }
                if (bodyEl) {
                    bodyEl.innerHTML = (audit.checks || []).map((c) => {
                        const badgeClass = c.status === 'PASS' ? 'bg-success' : c.status === 'WARN' ? 'bg-warning text-dark' : 'bg-danger';
                        const label = c.status === 'PASS' ? 'ĐẠT' : c.status === 'WARN' ? 'CẢNH BÁO' : 'CHƯA ĐẠT';
                        return `
                            <tr>
                                <td style="font-weight:600;font-size:13px">${esc(c.slide)}</td>
                                <td><span class="badge ${badgeClass}">${label}</span></td>
                                <td style="font-size:12px;color:var(--text-secondary)">${esc(c.detail)}</td>
                            </tr>
                        `;
                    }).join('');
                }
            }
            if (data.dependencyAudit) {
                renderDependencyAudit(data.dependencyAudit);
            }

            // 2. Chế độ IDS/IPS & thống kê (Tab 2)
            const modeBadge = document.getElementById('secModeBadge');
            const btnIds = document.getElementById('btnModeIDS');
            const btnIps = document.getElementById('btnModeIPS');

            if (modeBadge) {
                modeBadge.textContent = data.wafMode === 'IPS' ? 'IPS (Chủ động chặn)' : 'IDS (Chỉ cảnh báo)';
                modeBadge.className = data.wafMode === 'IPS' ? 'badge bg-success' : 'badge bg-warning text-dark';
            }
            if (btnIds && btnIps) {
                btnIds.className = data.wafMode === 'IDS' ? 'btn btn-sm btn-warning' : 'btn btn-sm btn-outline-warning';
                btnIps.className = data.wafMode === 'IPS' ? 'btn btn-sm btn-success' : 'btn btn-sm btn-outline-success';
            }

            const statBlocked = document.getElementById('secStatBlocked');
            const statAlerts = document.getElementById('secStatAlerts');
            const statHttps = document.getElementById('secStatHttps');
            const statIp = document.getElementById('secStatClientIp');

            if (statBlocked) statBlocked.textContent = data.summary?.totalBlocked ?? 0;
            if (statAlerts) statAlerts.textContent = data.summary?.totalAlerts ?? 0;
            if (statHttps) {
                statHttps.innerHTML = data.httpsEnabled
                    ? `<span class="text-success">HTTPS Bật (:${data.httpsPort})</span>`
                    : `<span class="text-warning">HTTP</span>`;
            }
            if (statIp) statIp.textContent = data.clientIp || '127.0.0.1';

            // Security Logs (có hỗ trợ lọc realtime theo IP / loại tấn công)
            cachedSecurityLogs = data.securityLogs || [];
            renderSecurityLogsTable();

            // IP Blacklist
            const ipBody = document.getElementById('secBlockedIpsBody');
            if (ipBody) {
                const ips = data.blockedIps || [];
                if (ips.length === 0) {
                    ipBody.innerHTML = '<tr><td colspan="5" class="text-center" style="color:var(--text-muted)">Chưa có IP nào bị chặn.</td></tr>';
                } else {
                    ipBody.innerHTML = ips.map((item) => `
                        <tr>
                            <td><code>${esc(item.ip_address)}</code></td>
                            <td style="font-size:13px">${esc(item.reason)}</td>
                            <td>${esc(item.blocked_by)}</td>
                            <td style="font-size:12px">${item.expires_at ? esc(fmtTime(item.expires_at)) : 'Vĩnh viễn'}</td>
                            <td>
                                <button class="btn btn-sm btn-outline-success" onclick="secUnblockIp('${esc(item.ip_address)}')">
                                    <i class="bi bi-unlock me-1"></i>Gỡ chặn
                                </button>
                            </td>
                        </tr>
                    `).join('');
                }
            }

            // 3. 2FA, Mật khẩu 90 ngày & Rà soát quyền (Tab 3)
            const totpBadge = document.getElementById('sec2faStatusBadge');
            const totpEnableBox = document.getElementById('sec2faEnableSection');
            const totpDisableBox = document.getElementById('sec2faDisableSection');
            const pwdUpdatedEl = document.getElementById('secPwdUpdatedAt');

            if (totpBadge) {
                const enabled = Boolean(data.adminSecurity?.totpEnabled);
                totpBadge.textContent = enabled ? 'Đang BẬT (An toàn)' : 'Đang TẮT';
                totpBadge.className = enabled ? 'badge bg-success' : 'badge bg-secondary';
                if (totpEnableBox) totpEnableBox.classList.toggle('d-none', enabled);
                if (totpDisableBox) totpDisableBox.classList.toggle('d-none', !enabled);
            }
            if (pwdUpdatedEl) {
                const daysLeft = data.adminSecurity?.passwordDaysRemaining ?? 0;
                const expired = Boolean(data.adminSecurity?.passwordExpired);
                pwdUpdatedEl.innerHTML = data.adminSecurity?.passwordUpdatedAt
                    ? `${esc(fmtTime(data.adminSecurity.passwordUpdatedAt))} — ${
                          expired
                              ? '<span class="badge bg-danger">Đã quá hạn 90 ngày!</span>'
                              : `<span class="badge bg-success">Còn ${daysLeft} ngày</span>`
                      }`
                    : '<span class="badge bg-warning text-dark">Chưa cập nhật theo chính sách 90 ngày</span>';
            }

            const reviewBody = document.getElementById('secAccessReviewBody');
            if (reviewBody) {
                const users = data.accessReview || [];
                const currentUsername = data.adminSecurity?.username;
                reviewBody.innerHTML = users.map((u) => {
                    const isSelf = u.username === currentUsername;
                    return `
                    <tr>
                        <td><strong>${esc(u.username)}</strong><br><small style="color:var(--text-muted)">${esc(u.full_name)}</small></td>
                        <td>
                            <select class="form-select form-select-sm" style="min-width:105px" ${isSelf ? 'disabled title="Không thể tự đổi quyền của chính mình"' : `onchange="secChangeUserRole(${u.id}, '${esc(u.username)}', this.value)"`}>
                                <option value="staff" ${u.role === 'staff' ? 'selected' : ''}>staff</option>
                                <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option>
                            </select>
                        </td>
                        <td>${u.active ? '<span class="badge bg-success">Hoạt động</span>' : '<span class="badge bg-danger">Đã khóa</span>'}</td>
                        <td>
                            <div class="d-flex align-items-center gap-1 flex-wrap">
                                ${u.totpEnabled
                                    ? `<span class="badge bg-success">Bật</span>${isSelf ? '' : `<button class="btn btn-sm btn-outline-danger py-0 px-1" style="font-size:11px" onclick="secDisableUser2FA(${u.id}, '${esc(u.username)}')">Tắt</button>`}`
                                    : `<span class="badge bg-secondary">Tắt</span>${isSelf ? '' : `<button class="btn btn-sm btn-outline-info py-0 px-1" style="font-size:11px" onclick="secOpenUser2FAModal(${u.id}, '${esc(u.username)}')">Cấp 2FA</button>`}`}
                            </div>
                        </td>
                        <td style="font-size:12px">${u.lastLoginAt ? `${esc(fmtTime(u.lastLoginAt))}<br><code>${esc(u.lastLoginIp || '')}</code>` : 'Chưa đăng nhập'}</td>
                        <td>${u.passwordExpired ? '<span class="badge bg-warning text-dark">Cần đổi</span>' : `<span class="badge bg-success">Còn ${u.passwordDaysRemaining}d</span>`}</td>
                        <td>
                            ${isSelf
                                ? '<span style="font-size:12px;color:var(--text-muted)">Đang đăng nhập</span>'
                                : `<button class="btn btn-sm ${u.active ? 'btn-outline-danger' : 'btn-outline-success'}" onclick="secToggleUserAccess(${u.id})">
                                       ${u.active ? 'Thu hồi quyền' : 'Cấp lại quyền'}
                                   </button>`}
                        </td>
                    </tr>`;
                }).join('');
            }

            // 4. Audit Logs (Tab 4)
            const auditBody = document.getElementById('secAuditLogsBody');
            if (auditBody) {
                const audits = data.auditLogs || [];
                if (audits.length === 0) {
                    auditBody.innerHTML = '<tr><td colspan="6" class="text-center" style="color:var(--text-muted)">Chưa có nhật ký thao tác.</td></tr>';
                } else {
                    auditBody.innerHTML = audits.map((a) => `
                        <tr>
                            <td style="white-space:nowrap;font-size:12px">${esc(fmtTime(a.created_at))}</td>
                            <td><strong>${esc(a.username)}</strong> <small class="text-muted">(${esc(a.role)})</small></td>
                            <td><span class="badge bg-info text-dark">${esc(a.action)}</span></td>
                            <td>${esc(a.target || '-')}</td>
                            <td><code>${esc(a.ip_address || '-')}</code></td>
                            <td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px" title="${esc(a.details)}">${esc(a.details || '-')}</td>
                        </tr>
                    `).join('');
                }
            }

            // 5. Backup & Auto-Backup Scheduler (Tab 5)
            const autoChk = document.getElementById('secAutoBackupEnabled');
            const autoHours = document.getElementById('secAutoBackupHours');
            if (autoChk && data.autoBackup) autoChk.checked = Boolean(data.autoBackup.enabled);
            if (autoHours && data.autoBackup) autoHours.value = data.autoBackup.intervalHours || 24;

            const backupBody = document.getElementById('secBackupsBody');
            if (backupBody) {
                const backups = data.backups || [];
                if (backups.length === 0) {
                    backupBody.innerHTML = '<tr><td colspan="6" class="text-center" style="color:var(--text-muted)">Chưa có bản sao lưu nào. Hãy bấm "Tạo bản sao lưu ngay".</td></tr>';
                } else {
                    backupBody.innerHTML = backups.map((b) => `
                        <tr>
                            <td><code>${esc(b.fileName)}</code></td>
                            <td style="font-size:12px">${esc(fmtTime(b.createdAt))}</td>
                            <td>${b.tablesCount} bảng / ${b.totalRows} dòng</td>
                            <td>${(b.sizeBytes / 1024).toFixed(1)} KB</td>
                            <td>
                                ${b.integrityValid
                                    ? '<span class="badge bg-success"><i class="bi bi-check-circle me-1"></i>SHA-256 Hợp lệ</span>'
                                    : '<span class="badge bg-danger"><i class="bi bi-exclamation-triangle me-1"></i>Sai lệch!</span>'}
                            </td>
                            <td class="d-flex gap-1 flex-wrap">
                                <button class="btn btn-sm btn-outline-info" onclick="secDownloadBackup('${esc(b.fileName)}')" title="Tải về lưu ngoại tuyến"><i class="bi bi-download"></i></button>
                                <button class="btn btn-sm btn-outline-warning" onclick="secRestoreBackup('${esc(b.fileName)}')"><i class="bi bi-arrow-counterclockwise me-1"></i>Phục hồi</button>
                                <button class="btn btn-sm btn-outline-danger" onclick="secDeleteBackup('${esc(b.fileName)}')"><i class="bi bi-trash"></i></button>
                            </td>
                        </tr>
                    `).join('');
                }
            }

            // 6. Sự cố bảo mật 6 bước (Tab 6)
            const incBody = document.getElementById('secIncidentsBody');
            if (incBody) {
                const incidents = data.incidents || [];
                if (incidents.length === 0) {
                    incBody.innerHTML = '<tr><td colspan="6" class="text-center" style="color:var(--text-muted)">Chưa có sự cố bảo mật nào được ghi nhận.</td></tr>';
                } else {
                    incBody.innerHTML = incidents.map((inc) => {
                        const sevClass = inc.severity === 'CRITICAL' || inc.severity === 'HIGH' ? 'bg-danger' : inc.severity === 'MEDIUM' ? 'bg-warning text-dark' : 'bg-info text-dark';
                        const options = Object.entries(INCIDENT_STEP_LABELS)
                            .map(([k, lbl]) => `<option value="${k}" ${inc.status === k ? 'selected' : ''}>${lbl}</option>`)
                            .join('');
                        return `
                            <tr>
                                <td>#${inc.id}</td>
                                <td><strong>${esc(inc.title)}</strong><br><small style="color:var(--text-muted)">${esc(inc.description || '')}</small></td>
                                <td><span class="badge ${sevClass}">${esc(inc.severity)}</span></td>
                                <td style="font-size:12px">${esc(inc.reported_by)}<br>${esc(fmtTime(inc.created_at))}</td>
                                <td>
                                    <select class="form-select form-select-sm" style="min-width:190px" onchange="secUpdateIncidentStatus(${inc.id}, this.value)">
                                        ${options}
                                    </select>
                                </td>
                                <td style="font-size:12px">${esc(inc.resolution_notes || '-')}</td>
                            </tr>
                        `;
                    }).join('');
                }
            }
        } catch (err) {
            console.error('[SecuritySettings]', err);
        }
    }

    async function runDepAudit() {
        const btn = document.getElementById('btnRunDepAudit');
        if (btn) btn.disabled = true;
        try {
            notify('Đang quét lỗ hổng thư viện (npm audit)...', 'info');
            const report = await apiCall('/api/security/dependency-audit', { method: 'POST' });
            renderDependencyAudit(report);
            notify(`Quét hoàn tất: ${report.vulnerabilities?.total ?? 0} lỗ hổng CVE.`, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi quét lỗ hổng thư viện', 'danger');
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function setWafMode(mode) {
        try {
            const res = await apiCall('/api/security/waf-mode', {
                method: 'PUT',
                body: JSON.stringify({ mode }),
            });
            notify(res.message || `Đã chuyển sang ${mode}`, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi đổi chế độ', 'danger');
        }
    }

    async function blockIpManual() {
        const ip = document.getElementById('secBlockIpInput')?.value.trim();
        const reason = document.getElementById('secBlockReasonInput')?.value.trim();
        const duration = document.getElementById('secBlockDurationInput')?.value.trim();
        if (!ip) return notify('Vui lòng nhập IP cần chặn', 'warning');

        try {
            const res = await apiCall('/api/security/block-ip', {
                method: 'POST',
                body: JSON.stringify({
                    ip_address: ip,
                    reason: reason || 'Quản trị viên chặn thủ công',
                    duration_minutes: duration ? Number(duration) : 15,
                }),
            });
            document.getElementById('secBlockIpInput').value = '';
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi chặn IP', 'danger');
        }
    }

    async function unblockIp(ip) {
        try {
            const res = await apiCall(`/api/security/block-ip/${encodeURIComponent(ip)}`, { method: 'DELETE' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi gỡ chặn IP', 'danger');
        }
    }

    async function clearSecurityLogs() {
        if (!confirm('Bạn có chắc muốn dọn sạch nhật ký cảnh báo bảo mật?')) return;
        try {
            const res = await apiCall('/api/security/logs', { method: 'DELETE' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi xóa log', 'danger');
        }
    }

    async function viewRawLog(type) {
        try {
            const res = await apiCall(`/api/security/raw-logs/${type}`);
            const box = document.getElementById('secRawLogPreview');
            if (!box) return;
            box.classList.remove('d-none');
            box.textContent = (res.lines && res.lines.length > 0)
                ? res.lines.join('\n')
                : `(File ${type}.log chưa có dữ liệu)`;
        } catch (err) {
            notify(err.message || 'Lỗi đọc file log', 'danger');
        }
    }

    function renderSecurityLogsTable() {
        const secBody = document.getElementById('secLogsTableBody');
        if (!secBody) return;
        const keyword = (document.getElementById('secLogSearchInput')?.value || '').trim().toLowerCase();
        const typeFilter = (document.getElementById('secLogTypeFilter')?.value || '').trim().toUpperCase();

        const logs = cachedSecurityLogs.filter((l) => {
            if (typeFilter && String(l.attack_type || '').toUpperCase() !== typeFilter) return false;
            if (keyword) {
                const hay = `${l.ip_address} ${l.path} ${l.attack_type} ${l.payload}`.toLowerCase();
                if (!hay.includes(keyword)) return false;
            }
            return true;
        });

        if (logs.length === 0) {
            secBody.innerHTML = '<tr><td colspan="6" class="text-center" style="color:var(--text-muted)">Không có bản ghi an ninh phù hợp.</td></tr>';
            return;
        }

        secBody.innerHTML = logs.map((l) => `
            <tr>
                <td style="white-space:nowrap;font-size:12px">${esc(fmtTime(l.created_at))}</td>
                <td><code>${esc(l.ip_address)}</code></td>
                <td><span class="badge bg-danger">${esc(l.attack_type)}</span></td>
                <td style="font-size:12px">${esc(l.method)} ${esc(l.path)}</td>
                <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px" title="${esc(l.payload)}"><code>${esc(l.payload)}</code></td>
                <td><span class="badge ${l.action === 'BLOCKED' ? 'bg-danger' : 'bg-warning text-dark'}">${esc(l.action)}</span></td>
            </tr>
        `).join('');
    }

    async function exportSecurityLogsCsv() {
        try {
            const token = typeof getToken === 'function' ? getToken() : localStorage.getItem('token');
            const resp = await fetch('/api/security/logs/export.csv', {
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!resp.ok) throw new Error('Không thể xuất báo cáo CSV');
            const blob = await resp.blob();
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `security-logs-${new Date().toISOString().slice(0, 10)}.csv`;
            link.click();
            URL.revokeObjectURL(link.href);
            notify('Đã xuất báo cáo nhật ký an ninh (CSV).', 'success');
        } catch (err) {
            notify(err.message || 'Lỗi xuất báo cáo CSV', 'danger');
        }
    }

    async function revokeAllMySessions() {
        if (!confirm('Đăng xuất toàn bộ các thiết bị/trình duyệt khác đang dùng tài khoản Admin này?')) return;
        try {
            const res = await apiCall('/api/security/revoke-sessions', { method: 'POST' });
            if (res?.token) {
                localStorage.setItem('token', res.token);
            }
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi thu hồi phiên đăng nhập', 'danger');
        }
    }

    async function setup2FA() {
        try {
            const res = await apiCall('/api/security/2fa/setup', { method: 'POST' });
            const box = document.getElementById('sec2faQrBox');
            const qrContainer = document.getElementById('sec2faQrCanvas');
            const secretText = document.getElementById('sec2faSecretKey');

            if (box) box.classList.remove('d-none');
            if (secretText) secretText.textContent = res.secret;
            if (qrContainer) {
                qrContainer.innerHTML = '';
                if (typeof QRCode !== 'undefined') {
                    new QRCode(qrContainer, { text: res.otpauthUrl, width: 180, height: 180 });
                }
            }
            notify(res.message, 'info');
        } catch (err) {
            notify(err.message || 'Lỗi tạo mã QR 2FA', 'danger');
        }
    }

    async function enable2FA() {
        const code = document.getElementById('sec2faVerifyCode')?.value.trim();
        if (!code) return notify('Vui lòng nhập mã 6 chữ số từ Google Authenticator', 'warning');
        try {
            const res = await apiCall('/api/security/2fa/enable', {
                method: 'POST',
                body: JSON.stringify({ code }),
            });
            document.getElementById('sec2faVerifyCode').value = '';
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Kích hoạt 2FA thất bại', 'danger');
        }
    }

    async function disable2FA() {
        const password = document.getElementById('sec2faDisablePwd')?.value;
        if (!password) return notify('Vui lòng nhập mật khẩu hiện tại để tắt 2FA', 'warning');
        try {
            const res = await apiCall('/api/security/2fa/disable', {
                method: 'POST',
                body: JSON.stringify({ password }),
            });
            document.getElementById('sec2faDisablePwd').value = '';
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Tắt 2FA thất bại', 'danger');
        }
    }

    async function changeAdminPassword() {
        const currentPassword = document.getElementById('secCurrentPwd')?.value;
        const newPassword = document.getElementById('secNewPwd')?.value;
        if (!currentPassword || !newPassword) {
            return notify('Vui lòng nhập đầy đủ mật khẩu hiện tại và mật khẩu mới', 'warning');
        }
        try {
            const res = await apiCall('/api/security/change-password', {
                method: 'POST',
                body: JSON.stringify({ currentPassword, newPassword }),
            });
            if (res?.token) {
                localStorage.setItem('token', res.token);
            }
            document.getElementById('secCurrentPwd').value = '';
            document.getElementById('secNewPwd').value = '';
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Đổi mật khẩu thất bại', 'danger');
        }
    }

    async function toggleUserAccess(userId) {
        try {
            const res = await apiCall(`/api/security/access-review/${userId}/toggle`, { method: 'PUT' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi cập nhật quyền truy cập', 'danger');
        }
    }

    async function changeUserRole(userId, username, newRole) {
        if (!confirm(`Đổi vai trò của "${username}" sang "${newRole.toUpperCase()}"?`)) {
            await loadSecurityOverview();
            return;
        }
        try {
            const res = await apiCall(`/api/security/access-review/${userId}/role`, {
                method: 'PUT',
                body: JSON.stringify({ role: newRole }),
            });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi đổi vai trò', 'danger');
            await loadSecurityOverview();
        }
    }

    async function openUser2FAModal(userId, username) {
        try {
            const res = await apiCall(`/api/security/access-review/${userId}/2fa/setup`, { method: 'POST' });
            document.getElementById('user2faTargetId').value = userId;
            document.getElementById('user2faTargetName').textContent = username;
            document.getElementById('user2faSecretKey').textContent = res.secret;
            document.getElementById('user2faVerifyCode').value = '';

            const qrCanvas = document.getElementById('user2faQrCanvas');
            qrCanvas.innerHTML = '';
            if (typeof QRCode !== 'undefined') {
                new QRCode(qrCanvas, { text: res.otpauthUrl, width: 190, height: 190 });
            }

            const modalEl = document.getElementById('user2faModal');
            if (modalEl && typeof bootstrap !== 'undefined') {
                bootstrap.Modal.getOrCreateInstance(modalEl).show();
            }
        } catch (err) {
            notify(err.message || 'Lỗi tạo mã QR 2FA cho nhân viên', 'danger');
        }
    }

    async function confirmUser2FA() {
        const userId = document.getElementById('user2faTargetId')?.value;
        const code = document.getElementById('user2faVerifyCode')?.value.trim();
        if (!code) return notify('Vui lòng nhập mã 6 chữ số từ Google Authenticator', 'warning');

        try {
            const res = await apiCall(`/api/security/access-review/${userId}/2fa/enable`, {
                method: 'POST',
                body: JSON.stringify({ code }),
            });
            const modalEl = document.getElementById('user2faModal');
            if (modalEl && typeof bootstrap !== 'undefined') {
                bootstrap.Modal.getOrCreateInstance(modalEl).hide();
            }
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Kích hoạt 2FA thất bại', 'danger');
        }
    }

    async function disableUser2FA(userId, username) {
        if (!confirm(`Tắt xác thực 2 lớp (2FA) cho tài khoản "${username}"?`)) return;
        try {
            const res = await apiCall(`/api/security/access-review/${userId}/2fa/disable`, { method: 'POST' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Tắt 2FA thất bại', 'danger');
        }
    }

    async function saveAutoBackup() {
        const enabled = Boolean(document.getElementById('secAutoBackupEnabled')?.checked);
        const intervalHours = Number(document.getElementById('secAutoBackupHours')?.value || 24);
        try {
            const res = await apiCall('/api/security/backups/schedule', {
                method: 'PUT',
                body: JSON.stringify({ enabled, intervalHours }),
            });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi lưu cấu hình sao lưu tự động', 'danger');
        }
    }

    async function verifyAllBackups() {
        try {
            const res = await apiCall('/api/security/backups/verify-all', { method: 'POST' });
            notify(res.message, res.corruptedCount === 0 ? 'success' : 'danger');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi kiểm tra toàn vẹn', 'danger');
        }
    }

    async function createBackup() {
        try {
            const res = await apiCall('/api/security/backups', { method: 'POST' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi tạo bản sao lưu', 'danger');
        }
    }

    async function downloadBackup(fileName) {
        try {
            const token = typeof getToken === 'function' ? getToken() : localStorage.getItem('token');
            const resp = await fetch(`/api/security/backups/${encodeURIComponent(fileName)}/download`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!resp.ok) throw new Error('Không thể tải file sao lưu');
            const blob = await resp.blob();
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = fileName;
            link.click();
            URL.revokeObjectURL(link.href);
        } catch (err) {
            notify(err.message || 'Lỗi tải file sao lưu', 'danger');
        }
    }

    async function restoreBackup(fileName) {
        if (!confirm(`Phục hồi dữ liệu từ "${fileName}" sẽ ghi đè dữ liệu hiện tại. Bạn chắc chắn muốn tiếp tục?`)) return;
        try {
            const res = await apiCall(`/api/security/backups/${encodeURIComponent(fileName)}/restore`, { method: 'POST' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi phục hồi dữ liệu', 'danger');
        }
    }

    async function deleteBackup(fileName) {
        if (!confirm(`Xóa bản sao lưu "${fileName}"?`)) return;
        try {
            const res = await apiCall(`/api/security/backups/${encodeURIComponent(fileName)}`, { method: 'DELETE' });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi xóa bản sao lưu', 'danger');
        }
    }

    async function createIncident() {
        const title = document.getElementById('secIncTitle')?.value.trim();
        const severity = document.getElementById('secIncSeverity')?.value || 'MEDIUM';
        const description = document.getElementById('secIncDesc')?.value.trim();
        if (!title) return notify('Vui lòng nhập tiêu đề sự cố bảo mật', 'warning');

        try {
            const res = await apiCall('/api/security/incidents', {
                method: 'POST',
                body: JSON.stringify({ title, severity, description }),
            });
            document.getElementById('secIncTitle').value = '';
            document.getElementById('secIncDesc').value = '';
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi báo cáo sự cố', 'danger');
        }
    }

    async function updateIncidentStatus(id, status) {
        try {
            const res = await apiCall(`/api/security/incidents/${id}`, {
                method: 'PUT',
                body: JSON.stringify({ status, resolution_notes: `Cập nhật bước: ${INCIDENT_STEP_LABELS[status] || status}` }),
            });
            notify(res.message, 'success');
            await loadSecurityOverview();
        } catch (err) {
            notify(err.message || 'Lỗi cập nhật trạng thái sự cố', 'danger');
        }
    }

    function bindRealtimeAlerts() {
        if (typeof io === 'undefined') return;
        const token = typeof getToken === 'function' ? getToken() : localStorage.getItem('token');
        if (!token) return;
        try {
            const socket = io({ auth: { token } });
            socket.on('security:alert', (evt) => {
                notify(`[${evt.action}] Phát hiện ${evt.attack_type} từ ${evt.ip_address}`, evt.action === 'BLOCKED' ? 'danger' : 'warning');
                if (securityLoaded) loadSecurityOverview();
            });
            socket.on('security:ip_blocked', () => {
                if (securityLoaded) loadSecurityOverview();
            });
        } catch {
            // Bỏ qua nếu kết nối realtime chưa sẵn sàng
        }
    }

    window.loadSecurityOverview = loadSecurityOverview;
    window.secRunDepAudit = runDepAudit;
    window.secSetWafMode = setWafMode;
    window.secBlockIpManual = blockIpManual;
    window.secUnblockIp = unblockIp;
    window.secClearLogs = clearSecurityLogs;
    window.secViewRawLog = viewRawLog;
    window.secFilterLogs = renderSecurityLogsTable;
    window.secExportLogsCsv = exportSecurityLogsCsv;
    window.secRevokeAllSessions = revokeAllMySessions;
    window.secSetup2FA = setup2FA;
    window.secEnable2FA = enable2FA;
    window.secDisable2FA = disable2FA;
    window.secChangeAdminPassword = changeAdminPassword;
    window.secToggleUserAccess = toggleUserAccess;
    window.secChangeUserRole = changeUserRole;
    window.secOpenUser2FAModal = openUser2FAModal;
    window.secConfirmUser2FA = confirmUser2FA;
    window.secDisableUser2FA = disableUser2FA;
    window.secSaveAutoBackup = saveAutoBackup;
    window.secVerifyAllBackups = verifyAllBackups;
    window.secCreateBackup = createBackup;
    window.secDownloadBackup = downloadBackup;
    window.secRestoreBackup = restoreBackup;
    window.secDeleteBackup = deleteBackup;
    window.secCreateIncident = createIncident;
    window.secUpdateIncidentStatus = updateIncidentStatus;

    document.addEventListener('DOMContentLoaded', () => {
        const panel = document.getElementById('settingsSecurity');
        if (panel) {
            panel.addEventListener('shown.bs.collapse', () => {
                securityLoaded = true;
                loadSecurityOverview();
            });
        }
        bindRealtimeAlerts();
    });
})();
