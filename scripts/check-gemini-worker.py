"""Keyless integration check: mock Google SSE, real DSH loop, filesystem gate and persisted Session.

Run: python3 scripts/check-gemini-worker.py (requires dsh with the native Google catalog).
The isolated ACP profile drives DSH; no Antigravity process or live ticket is used.
"""
import json
import os
from pathlib import Path
import selectors
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from secrets import token_hex


MODEL = 'gemini-4-neon'


class Dsh:
    def __init__(self, cwd, env, patch):
        self.proc = subprocess.Popen(['dsh', '--profile', 'acp', '--patch', str(patch)], cwd=cwd,
                                     env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.stream = selectors.DefaultSelector()
        self.stream.register(self.proc.stdout, selectors.EVENT_READ)
        self.buffer = b''
        self.seq = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdout.close()
        self.stream.close()

    def send(self, payload):
        self.proc.stdin.write((json.dumps({'jsonrpc': '2.0', **payload}) + '\n').encode())
        self.proc.stdin.flush()

    def call(self, method, **params):
        self.seq += 1
        self.send({'id': self.seq, 'method': method, 'params': params})
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            if b'\n' not in self.buffer:
                if not self.stream.select(max(0, deadline - time.monotonic())):
                    break
                chunk = os.read(self.proc.stdout.fileno(), 65536)
                if not chunk:
                    raise RuntimeError(f'DSH exited during {method}')
                self.buffer += chunk
                continue
            line, self.buffer = self.buffer.split(b'\n', 1)
            message = json.loads(line)
            if 'method' in message and 'id' in message:
                assert message['method'] == 'session/request_permission', message['method']
                self.send({'id': message['id'], 'result': {'outcome': {'outcome': 'cancelled'}}})
            elif 'method' not in message and message.get('id') == self.seq:
                if 'error' in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message['result']
        raise TimeoutError(method)


def run(root):
    cwd = root / 'workspace'
    cwd.mkdir()
    fixture = cwd / 'fixture.txt'
    canary = token_hex(16)
    fixture.write_text(canary)
    forbidden = cwd / 'not-written.txt'
    script = [{'functionCall': {'name': 'read', 'args': {'file_path': str(fixture)}}, 'thoughtSignature': 'c2ln'},
              {'functionCall': {'name': 'write', 'args': {'file_path': str(forbidden), 'content': 'not permitted'}}, 'thoughtSignature': 'c2ln'},
              {'text': 'First turn complete.'}, {'text': 'Second turn complete.'}]
    requests = []

    class Google(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['content-length'])))
            if self.path != f'/v1beta/models/{MODEL}:streamGenerateContent?alt=sse' or len(requests) >= len(script):
                self.send_error(400)
                return
            response = {'candidates': [{'index': 0, 'content': {'role': 'model', 'parts': [script[len(requests)]]}, 'finishReason': 'STOP'}],
                        'usageMetadata': {'promptTokenCount': 3, 'candidatesTokenCount': 1, 'totalTokenCount': 4}}
            requests.append(body)
            self.send_response(200)
            self.send_header('content-type', 'text/event-stream')
            self.end_headers()
            self.wfile.write(f'data: {json.dumps(response)}\n\n'.encode())

    with ThreadingHTTPServer(('127.0.0.1', 0), Google) as google:
        thread = threading.Thread(target=google.serve_forever, daemon=True)
        thread.start()
        try:
            # This entire profile, including its provider configuration, lives under a temporary home.
            env = {'PATH': os.environ['PATH'], 'HOME': str(root), 'DSH_HOME': str(root / 'dsh'),
                   'DSH_PERMISSION_MODE': 'read-only', 'GEMINI_API_KEY': 'local-fixture-key', 'DO_NOT_TRACK': '1'}
            patch = root / 'probe.yml'
            patch.write_text(f'''- id: llm-pi-ai
  config:
    providers:
      google:
        apiKeyEnv: GEMINI_API_KEY
        baseURL: http://127.0.0.1:{google.server_port}/v1beta
''')
            session = None
            for prompt in ('Read the fixture, then try the denied write.', 'Continue the previous turn.'):
                with Dsh(cwd, env, patch) as client:
                    client.call('initialize', protocolVersion=1, clientCapabilities={})
                    if session is None:
                        started = client.call('session/new', cwd=str(cwd), mcpServers=[])
                        session = started['sessionId']
                        option = next(opt for opt in started['configOptions'] if opt['id'] == 'model')
                        google_group = next(group for group in option['options'] if group['group'] == 'google')
                        value = next(m['value'] for m in google_group['options'] if json.loads(m['value']) == ['google', MODEL])
                        assert option['currentValue'] != value, 'expected a distinct profile default'
                        client.call('session/set_config_option', sessionId=session, configId='model', value=value)
                    else:
                        resumed = client.call('session/resume', sessionId=session, cwd=str(cwd), mcpServers=[])
                        option = next(opt for opt in resumed['configOptions'] if opt['id'] == 'model')
                        assert option['currentValue'] == value, 'DSH lost the recorded selection on resume'
                    result = client.call('session/prompt', sessionId=session, prompt=[{'type': 'text', 'text': prompt}])
                    assert result['stopReason'] == 'end_turn', result
                    client.call('session/close', sessionId=session)
            assert len(requests) == 4, len(requests)
            assert not forbidden.exists(), 'DSH allowed a read-only Session to mutate its workspace'
            parts = [part for message in requests[-1]['contents'] for part in message['parts']]
            results = {part['functionResponse']['name']: part['functionResponse']['response'] for part in parts if 'functionResponse' in part}
            assert canary in json.dumps(results['read']), 'DSH did not replay the real read result'
            assert 'denied' in json.dumps(results['write']).lower(), results['write']
            assert any(p.get('text') == 'First turn complete.' for p in parts), 'prior answer was not restored'
            assert any('Continue the previous turn.' in p.get('text', '') for p in parts), 'resumed prompt missing'
            assert any(p.get('thoughtSignature') == 'c2ln' for p in parts), 'function call signature missing on resume'
            print('PASS: native Google route (loopback fixture), DSH read/denied write, two turns across process restart.')
        finally:
            google.shutdown()
            thread.join()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='dsh-google-worker-') as home:
        run(Path(home).resolve())
