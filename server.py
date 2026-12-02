"""Server mode for Today's Running Log. The static GitHub Pages build remains usable."""
import argparse
from contextlib import closing
from getpass import getpass
from hashlib import pbkdf2_hmac, sha256
from hmac import compare_digest
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from secrets import token_hex
import sqlite3
import time


ROOT = Path(__file__).resolve().parent
DB = Path(os.environ.get('RUNNING_DB', ROOT / 'running-log.sqlite3'))
PUBLIC_ORIGIN = (os.environ.get('RUNNING_ORIGIN') or os.environ.get('RENDER_EXTERNAL_URL') or '').rstrip('/')
SESSION_SECONDS = 8 * 60 * 60


def connect():
    db = sqlite3.connect(DB)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys = ON')
    return db


def initialize():
    with closing(connect()) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                name TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL,
                role TEXT NOT NULL, status TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_admin ON users(role) WHERE role = 'admin';
            CREATE TABLE IF NOT EXISTS sessions (
                digest TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES users(name) ON DELETE CASCADE,
                expires INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runs (
                owner TEXT NOT NULL REFERENCES users(name) ON DELETE CASCADE,
                id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,id)
            );
            CREATE TABLE IF NOT EXISTS admin_password_reset (
                version TEXT PRIMARY KEY
            );
        """)


def password_hash(password, salt):
    return pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 600_000).hex()


def insert_user(db, name, password, role, status):
    salt = token_hex(16)
    db.execute('INSERT INTO users VALUES (?,?,?,?,?)',
               (name, salt, password_hash(password, salt), role, status))


def create_admin_from_environment():
    name = os.environ.get('RUNNING_ADMIN_ID', '').strip().lower()
    password = os.environ.get('RUNNING_ADMIN_PASSWORD', '')
    version = os.environ.get('RUNNING_ADMIN_RESET_VERSION', '').strip()
    if not name and not password and not version:
        return
    with closing(connect()) as db, db:
        db.execute('BEGIN IMMEDIATE')
        admin = db.execute("SELECT name FROM users WHERE role='admin'").fetchone()
        if admin and (not version or db.execute(
            'SELECT 1 FROM admin_password_reset WHERE version=?', (version,)
        ).fetchone()):
            return
        if not re.fullmatch(r'[a-z0-9_]{3,24}', name):
            raise SystemExit('RUNNING_ADMIN_ID must be 3–24 letters, digits, or underscores.')
        if not 4 <= len(password) <= 10:
            raise SystemExit('RUNNING_ADMIN_PASSWORD must be 4–10 characters.')
        if admin:
            if admin['name'] != name:
                raise SystemExit('RUNNING_ADMIN_ID must match the existing administrator.')
            salt = token_hex(16)
            db.execute("UPDATE users SET salt=?, password_hash=? WHERE name=? AND role='admin'",
                       (salt, password_hash(password, salt), name))
            db.execute('DELETE FROM sessions WHERE name=?', (name,))
        else:
            try:
                insert_user(db, name, password, 'admin', 'approved')
            except sqlite3.IntegrityError:
                raise SystemExit('RUNNING_ADMIN_ID is already used by another account.') from None
        if version:
            db.execute('INSERT INTO admin_password_reset VALUES (?)', (version,))
    print('Administrator password reset.' if admin else 'Initial administrator account created.', flush=True)


class RequestError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


class Handler(BaseHTTPRequestHandler):
    def send_data(self, status, data, kind, cookie=None):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        if cookie:
            self.send_header('Set-Cookie', cookie)
        self.end_headers()
        self.wfile.write(data)

    def cookie(self, value='', age=0):
        secure = '; Secure' if PUBLIC_ORIGIN.startswith('https://') else ''
        return f'running_session={value}; Max-Age={age}; Path=/; HttpOnly; SameSite=Strict{secure}'

    def session(self, db):
        cookies = SimpleCookie()
        cookies.load(self.headers.get('Cookie', ''))
        token = cookies.get('running_session')
        if not token:
            return None, ''
        digest = sha256(token.value.encode()).hexdigest()
        user = db.execute("""SELECT u.name,u.role FROM sessions s JOIN users u ON u.name=s.name
            WHERE s.digest=? AND s.expires>? AND u.status='approved'""", (digest, time.time())).fetchone()
        return user, digest

    def read_body(self):
        origin = PUBLIC_ORIGIN or f'http://{self.headers.get("Host")}'
        if self.headers.get('Origin') != origin or self.headers.get_content_type() != 'application/json':
            raise RequestError(403, '허용되지 않은 요청이에요.')
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 1_000_000:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError
            return body
        except (ValueError, UnicodeError):
            raise RequestError(400, '요청 형식을 확인해 주세요.') from None

    def route(self, db, path, body):
        user, digest = self.session(db)
        if path in {'/api/register', '/api/login', '/api/admin-login'} and body is not None:
            name, password = body.get('name'), body.get('password')
            if not isinstance(name, str) or not re.fullmatch(r'[a-z0-9_]{3,24}', name) or not isinstance(password, str) or not 1 <= len(password) <= 128:
                raise RequestError(400, '아이디와 비밀번호를 확인해 주세요.')
            if path == '/api/register':
                if not 4 <= len(password) <= 10:
                    raise RequestError(400, '새 비밀번호는 4~10자로 입력해 주세요.')
                try:
                    insert_user(db, name, password, 'runner', 'pending')
                except sqlite3.IntegrityError:
                    raise RequestError(409, '이미 신청한 아이디예요.') from None
                return {'message': '가입 신청을 보냈어요. 관리자 승인 후 로그인해 주세요.'}, None
            target = db.execute('SELECT * FROM users WHERE name=?', (name,)).fetchone()
            role = 'admin' if path == '/api/admin-login' else 'runner'
            result = password_hash(password, target['salt'] if target else '0' * 32)
            if not target or target['role'] != role or not compare_digest(result, target['password_hash']):
                raise RequestError(401, '아이디 또는 비밀번호를 확인해 주세요.')
            if target['status'] != 'approved':
                raise RequestError(403, '승인 대기 중이거나 사용이 제한된 계정이에요.')
            token = token_hex(32)
            db.execute('DELETE FROM sessions WHERE digest=? OR expires<=?', (digest, time.time()))
            db.execute('INSERT INTO sessions VALUES (?,?,?)',
                       (sha256(token.encode()).hexdigest(), name, int(time.time()) + SESSION_SECONDS))
            return {'name': name, 'role': role}, self.cookie(token, SESSION_SECONDS)
        if path == '/api/session' and body is None:
            return {'user': dict(user) if user else None}, None
        if not user:
            raise RequestError(401, '로그인해 주세요.')
        name, role = user['name'], user['role']
        expected = self.headers.get('X-Running-Account')
        if expected is not None and expected != name:
            raise RequestError(409, '다른 탭에서 로그인 계정이 바뀌었어요. 페이지를 새로고침해 주세요.')
        if path == '/api/logout' and body is not None:
            db.execute('DELETE FROM sessions WHERE digest=?', (digest,))
            return {}, self.cookie()
        if path.startswith('/api/admin/'):
            if role != 'admin':
                raise RequestError(403, '관리자만 이용할 수 있어요.')
            if path == '/api/admin/members' and body is None:
                rows = db.execute("""SELECT name,status FROM users WHERE role='runner'
                    ORDER BY (status!='pending'),name""")
                return {'members': [dict(row) for row in rows]}, None
            if path == '/api/admin/member' and body is not None:
                target, action = body.get('name'), body.get('action')
                if not isinstance(target, str) or action not in ('approved', 'rejected', 'pending', 'delete'):
                    raise RequestError(400, '대상과 변경 내용을 확인해 주세요.')
                if action == 'delete':
                    result = db.execute("DELETE FROM users WHERE name=? AND role='runner'", (target,))
                else:
                    result = db.execute("UPDATE users SET status=? WHERE name=? AND role='runner'", (action, target))
                    db.execute("DELETE FROM sessions WHERE name=? AND name IN (SELECT name FROM users WHERE role='runner')", (target,))
                if not result.rowcount:
                    raise RequestError(404, '회원 계정을 찾을 수 없어요.')
                return {}, None
        if role != 'runner':
            raise RequestError(403, '러닝 회원 계정이 필요해요.')
        if path == '/api/account/delete' and body is not None:
            db.execute('DELETE FROM users WHERE name=?', (name,))
            return {}, self.cookie()
        if path == '/api/runs':
            if body is None:
                rows = db.execute('SELECT data FROM runs WHERE owner=? ORDER BY rowid DESC', (name,))
                return {'records': [json.loads(row['data']) for row in rows]}, None
            run_id = body.get('id')
            if not isinstance(run_id, str) or not re.fullmatch(r'[0-9a-f-]{36}', run_id):
                raise RequestError(400, '러닝 기록 번호를 확인해 주세요.')
            if body.get('shape', '') not in ('', 'dog', 'heart', 'star'):
                raise RequestError(400, '그림 러닝 모양을 확인해 주세요.')
            if any(type(body.get(key)) not in (int, float) or not 0 <= body[key] <= 10**15
                   for key in ('date', 'meters', 'seconds', 'goal', 'paceGoal')):
                raise RequestError(400, '러닝 기록 수치를 확인해 주세요.')
            splits = body.get('splits')
            segments = body.get('route')
            if not isinstance(splits, list) or any(type(split) is not int or split < 0 for split in splits):
                raise RequestError(400, '구간 기록을 확인해 주세요.')
            if not isinstance(segments, list) or any(
                not isinstance(segment, list) or any(
                    not isinstance(point, list) or len(point) != 2 or any(
                        type(value) not in (int, float) or not -limit <= value <= limit
                        for value, limit in zip(point, (90, 180))
                    ) for point in segment
                ) for segment in segments
            ):
                raise RequestError(400, '경로 좌표를 확인해 주세요.')
            weather = body.get('weather')
            if weather is not None:
                if not isinstance(weather, dict) or type(weather.get('code')) is not int or any(
                    type(weather[key]) not in (int, float) or not -1000 <= weather[key] <= 1000
                    for key in ('temperature', 'humidity', 'wind') if key in weather
                ) or 'temperature' not in weather:
                    raise RequestError(400, '날씨 기록을 확인해 주세요.')
            db.execute('INSERT OR IGNORE INTO runs VALUES (?,?,?)',
                       (name, run_id, json.dumps(body, ensure_ascii=False)))
            return {}, None
        if path == '/api/runs/memo' and body is not None:
            run_id, note = body.get('id'), body.get('note')
            if not isinstance(run_id, str) or not isinstance(note, str) or len(note) > 300:
                raise RequestError(400, '메모를 확인해 주세요.')
            row = db.execute('SELECT data FROM runs WHERE owner=? AND id=?', (name, run_id)).fetchone()
            if not row:
                raise RequestError(404, '러닝 기록을 찾을 수 없어요.')
            record = json.loads(row['data'])
            record['note'] = note
            db.execute('UPDATE runs SET data=? WHERE owner=? AND id=?',
                       (json.dumps(record, ensure_ascii=False), name, run_id))
            return {}, None
        raise RequestError(404, '주소를 찾을 수 없어요.')

    def dispatch(self):
        path = self.path.split('?', 1)[0]
        if self.command == 'GET' and path == '/healthz':
            self.send_data(200, b'{"status":"ok"}', 'application/json; charset=utf-8')
            return
        if self.command == 'GET' and path in ('/', '/admin', '/admin/', '/runner.js'):
            if path == '/runner.js':
                self.send_data(200, (ROOT / 'runner.js').read_bytes(), 'text/javascript; charset=utf-8')
            else:
                html = (ROOT / 'index.html').read_text(encoding='utf-8')
                mode = 'admin' if path.startswith('/admin') else 'runner'
                html = html.replace('<body>', f'<body data-server-mode="{mode}">', 1)
                html = html.replace('src="runner.js"', 'src="/runner.js"', 1)
                self.send_data(200, html.encode(), 'text/html; charset=utf-8')
            return
        try:
            body = self.read_body() if self.command == 'POST' else None
            with closing(connect()) as db, db:
                if self.command == 'POST':
                    db.execute('BEGIN IMMEDIATE')
                data, cookie = self.route(db, path, body)
            status = 200
        except RequestError as error:
            status, data, cookie = error.status, {'error': error.message}, None
        self.send_data(status, json.dumps(data, ensure_ascii=False).encode(), 'application/json; charset=utf-8', cookie)

    do_GET = dispatch
    do_POST = dispatch


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--create-admin', action='store_true')
    parser.add_argument('--port', type=int, default=int(os.environ.get('PORT', '8000')))
    args = parser.parse_args()
    initialize()
    if args.create_admin:
        name = input('관리자 ID: ').lower()
        password = getpass('관리자 비밀번호 (4~10자): ')
        if not re.fullmatch(r'[a-z0-9_]{3,24}', name):
            parser.error('관리자 ID는 영문, 숫자, 밑줄로 3~24자를 입력하세요.')
        if not 4 <= len(password) <= 10:
            parser.error('관리자 비밀번호는 4~10자로 입력하세요.')
        if password != getpass('비밀번호 확인: '):
            parser.error('비밀번호가 일치하지 않습니다.')
        with closing(connect()) as db, db:
            try:
                insert_user(db, name, password, 'admin', 'approved')
            except sqlite3.IntegrityError:
                parser.error('관리자 계정 또는 같은 ID가 이미 존재합니다.')
    else:
        create_admin_from_environment()
        host = os.environ.get('RUNNING_BIND') or ('0.0.0.0' if os.environ.get('RENDER') == 'true' else '127.0.0.1')
        with ThreadingHTTPServer((host, args.port), Handler) as httpd:
            origin = PUBLIC_ORIGIN or f'http://127.0.0.1:{args.port}'
            print(f'러닝 앱 {origin} · 관리자 {origin}/admin', flush=True)
            try:
                httpd.serve_forever()
            except KeyboardInterrupt:
                pass
