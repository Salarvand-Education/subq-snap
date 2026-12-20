# subq-snap

سرویس کوچک تصمیم‌گیری سریع با مدل **SubQ Snap** (Decisions API). Claude Code به‌جای فکر کردن طولانی بین چند ابزار یا چند گزینه، از این سرویس می‌پرسد و جواب ساختارمند می‌گیرد.

- `server.js` — سرویس HTTP محلی روی `127.0.0.1:4107` با `GET /health` و `POST /decide`
- `mcp.js` — MCP server (stdio) با ابزار `snap_decide` برای Claude Code
- `cli.js` — دستور `snap` برای تست سریع
- `lib/subq.js` — منطق مشترک: اعتبارسنجی، ساخت درخواست SubQ، تبدیل پاسخ و خطاها

بدون وابستگی npm. فقط Node.js 22 یا بالاتر.

## نصب

```bash
git clone <repo-url> subq-snap
cd subq-snap
node -v   # باید 22 یا بالاتر باشد
npm test  # تست‌های آفلاین با mock
```

## تنظیم کلید

کلید را فقط در محیط بگذارید، نه در کد:

```bash
export SUBQ_API_KEY="..."
```

یا برای اجرا با systemd، در فایل `/etc/subq-snap.env` (فقط ریشه و کاربر سرویس بخوانند):

```bash
SUBQ_API_KEY=...
```

`.env.example` نام همه متغیرها را دارد. `.env` در `.gitignore` است.

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `SUBQ_API_KEY` | — | الزامی. کلید API ساب‌کیو |
| `SUBQ_BASE_URL` | `https://api.subq.ai/v1` | آدرس پایه API |
| `SUBQ_SNAP_MODEL` | `subq-snap-1.3` | مدل تصمیم (`subq-snap-latest` هم مجاز است) |
| `SUBQ_TIMEOUT_MS` | `15000` | مهلت تماس با SubQ |
| `SUBQ_STORE` | `false` | `true` یعنی SubQ ورودی و خروجی را ذخیره کند |
| `HOST` / `PORT` | `127.0.0.1` / `4107` | آدرس و پورت سرویس محلی |
| `SNAP_SERVICE_URL` | `http://127.0.0.1:4107` | آدرس سرویس برای CLI و MCP |
| `SNAP_MCP_DIRECT` | `0` | `1` یعنی MCP مستقیم به SubQ بزند، نه به سرویس محلی |

## اجرا

```bash
export SUBQ_API_KEY="..."
npm start
```

`GET /health`:

```bash
curl http://127.0.0.1:4107/health
```

`POST /decide` — سوال بله/خیر (بدون `options`):

```bash
curl -s http://127.0.0.1:4107/decide \
  -H 'content-type: application/json' \
  -d '{"situation":"تست‌ها روی شاخه main شکست خورده‌اند و یک نفر منتظر ادغام است.","question":"آیا اول باید تست‌ها را درست کنم؟"}'
```

خروجی:

```json
{
  "kind": "yes_no",
  "decision": "yes",
  "answer": true,
  "probability": 0.92,
  "confidence": 0.92,
  "model": "subq-snap-1.3",
  "explanation": "پاسخ بله است (احتمال بله 0.92، اطمینان 0.92)."
}
```

`POST /decide` — انتخاب از بین گزینه‌ها:

```bash
curl -s http://127.0.0.1:4107/decide \
  -H 'content-type: application/json' \
  -d '{"situation":"می‌خواهم متن داخل فایل‌های یک پوشه بزرگ را پیدا کنم.","question":"کدام ابزار را اول استفاده کنم؟","options":["grep","glob","جست‌وجوی وب"]}'
```

خروجی:

```json
{
  "kind": "choice",
  "decision": "grep",
  "choice": "grep",
  "probability": 0.87,
  "confidence": 0.79,
  "probabilities": { "grep": 0.87, "glob": 0.1, "جست‌وجوی وب": 0.03 },
  "model": "subq-snap-1.3",
  "explanation": "گزینه «grep» انتخاب شد (احتمال 0.87، اطمینان 0.79)."
}
```

`probability` برای بله/خیر یعنی احتمال «بله». `confidence` برای بله/خیر یعنی فاصله از ۰٫۵. برای انتخاب، `confidence` از خود SubQ می‌آید.

خطاها به این شکل برمی‌گردند: `{"error":{"code":"...","message":"..."}}`.

| کد HTTP | `error.code` | معنی |
|---|---|---|
| 400 | `invalid_json`، `invalid_request`، `invalid_options` | بدنه یا سوال بدشکل است |
| 401 | `invalid_api_key` | SubQ کلید را رد کرد |
| 402 | `insufficient_credits` | اعتبار حساب تمام شده |
| 403 | `model_not_allowed` | کلید اجازه این مدل را ندارد |
| 422 | `validation_error` | SubQ درخواست را نپذیرفت |
| 429 | `rate_limited` | محدودیت نرخ؛ بعد از `Retry-After` دوباره امتحان کنید |
| 500 | `missing_api_key` | `SUBQ_API_KEY` تنظیم نشده |
| 502 | `upstream_unreachable`، `upstream_unavailable`، `invalid_response` | SubQ در دسترس نیست یا پاسخ بد است |
| 504 | `timeout` | SubQ در مهلت جواب نداد |

## CLI

```bash
node cli.js "آیا تست‌ها را اجرا کنم؟" --situation "فایل‌ها را ویرایش کردم."
node cli.js "کدام ابزار؟" --options "grep" "glob" --situation "..." --json
node cli.js "سوال" --direct   # بدون سرویس محلی، مستقیم به SubQ
```

اگر `package.json` را با `npm link` نصب کنید، دستور `snap` هم در دسترس است. بدون `--situation`، متن سوال به‌عنوان وضعیت فرستاده می‌شود. `--url` آدرس سرویس را عوض می‌کند.

## اضافه کردن به Claude Code

MCP server روی همان ماشینی اجرا می‌شود که Claude Code روی آن است.

روش پیشنهادی (از سرویس محلی استفاده می‌کند):

```bash
claude mcp add subq-snap --scope user \
  -e SNAP_SERVICE_URL=http://127.0.0.1:4107 \
  -- node /opt/subq-snap/mcp.js
```

روش مستقیم (بدون سرویس HTTP؛ کلید در محیط Claude Code می‌ماند):

```bash
claude mcp add subq-snap --scope user \
  -e SUBQ_API_KEY=... \
  -e SNAP_MCP_DIRECT=1 \
  -- node /opt/subq-snap/mcp.js
```

بررسی: `claude mcp list` یا `/mcp` داخل Claude Code. ابزار `snap_decide` با ورودی `situation`، `question` و `options` اختیاری ظاهر می‌شود.

نکته: اگر Claude Code روی کامپیوتر شماست و سرویس روی سرور Ubuntu، یا `SNAP_MCP_DIRECT=1` بگذارید یا پورت ۴۱۰۷ را با تونل SSH جلو بیاورید (`ssh -L 4107:127.0.0.1:4107 user@server`). سرویس را روی `0.0.0.0` باز نکنید؛ احراز هویت ندارد.

## اجرا روی Ubuntu 22.04 با systemd

سرور فقط یک پروسه Node سبک است (چند ده مگابایت رم).

```bash
# 1. Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v

# 2. کاربر سرویس و کد
sudo useradd --system --home /opt/subq-snap --shell /usr/sbin/nologin subq
sudo mkdir -p /opt/subq-snap
sudo cp -r server.js mcp.js cli.js lib package.json /opt/subq-snap/
sudo chown -R subq:subq /opt/subq-snap

# 3. کلید در فایل محیطی
sudo tee /etc/subq-snap.env >/dev/null <<'EOF'
SUBQ_API_KEY=کلید-خود-را-اینجا-بگذارید
HOST=127.0.0.1
PORT=4107
EOF
sudo chown root:subq /etc/subq-snap.env
sudo chmod 640 /etc/subq-snap.env

# 4. سرویس systemd
sudo cp deploy/subq-snap.service /etc/systemd/system/subq-snap.service
sudo systemctl daemon-reload
sudo systemctl enable --now subq-snap
systemctl status subq-snap

# 5. بررسی
curl -s http://127.0.0.1:4107/health
journalctl -u subq-snap -f
```

### فایل‌های لازم روی سرور

برای خود سرویس فقط این‌ها لازم است:

- `server.js`
- `lib/subq.js`
- `package.json` (چون `"type": "module"` در آن است)
- `deploy/subq-snap.service`
- `/etc/subq-snap.env` (خودتان روی سرور می‌سازید؛ در ریپو نیست)

اگر MCP یا CLI را هم روی سرور اجرا می‌کنید، `mcp.js` و `cli.js` را هم کپی کنید. `test/`، `.git/` و `README.md` روی سرور لازم نیستند. هیچ `npm install` لازم نیست.

## تست

```bash
npm test          # آفلاین، با mock پاسخ SubQ؛ بدون کلید
npm run test:live # اختیاری؛ فقط وقتی SUBQ_API_KEY هست چند درخواست واقعی می‌زند
```

## امنیت

- کلید فقط از `SUBQ_API_KEY` خوانده می‌شود و هیچ‌جا ذخیره نمی‌شود.
- سرویس به‌طور پیش‌فرض فقط به `127.0.0.1` گوش می‌دهد و احراز هویت ندارد.
- `store` به‌طور پیش‌فرض `false` است تا ورودی‌ها در SubQ ذخیره نشوند.
- **آزمایش واقعی با SubQ را انجام ندادم، چون `SUBQ_API_KEY` در این محیط نیست.** اگر کلید را بگذارید، `npm run test:live` شکل واقعی پاسخ را بررسی می‌کند.
