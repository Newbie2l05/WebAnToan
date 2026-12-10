document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('loginForm');
    const errorDiv = document.getElementById('loginError');
    const totpGroup = document.getElementById('totpGroup');
    const totpInput = document.getElementById('totpCode');

    form.addEventListener('submit', async event => {
        event.preventDefault();
        errorDiv.classList.add('d-none');

        const username = document.getElementById('username').value.trim();
        const password = document.getElementById('password').value;
        const totpCode = totpInput ? totpInput.value.trim() : '';

        try {
            const payload = { username, password };
            if (totpCode) {
                payload.totpCode = totpCode;
            }

            const data = await apiCall('/api/login', {
                method: 'POST',
                body: JSON.stringify(payload)
            });

            if (!data) {
                return;
            }

            if (data.require2fa) {
                if (totpGroup) {
                    totpGroup.classList.remove('d-none');
                    totpInput.focus();
                }
                errorDiv.className = 'alert alert-info';
                errorDiv.textContent = data.message || 'Vui lòng nhập mã 2FA (6 chữ số).';
                errorDiv.classList.remove('d-none');
                return;
            }

            localStorage.setItem('token', data.token);
            localStorage.setItem('user', JSON.stringify(data.user));
            window.location.href = '/dashboard.html';
        } catch (err) {
            errorDiv.className = 'alert alert-danger';
            errorDiv.textContent = err.message || 'Đăng nhập thất bại';
            errorDiv.classList.remove('d-none');
        }
    });
});
