"""
Bohrium (bohr-123) image generation helper — reads BOHR_123_API_KEY silently from DSH config store.
Never prints or persists the API key.
"""
import os
import re
import json
import base64
import urllib.request
import urllib.error
from pathlib import Path

DSH_ROOT = Path(r'D:\Code\.dsh')
BASE_URL = 'https://open.bohrium.com/openapi/model-gateway/v1'


def load_api_key() -> str:
    if os.environ.get('BOHR_123_API_KEY'):
        return os.environ['BOHR_123_API_KEY']
    for fn in ['.env', '.credentials.yaml']:
        p = DSH_ROOT / fn
        if p.is_file():
            text = p.read_text(encoding='utf-8', errors='ignore')
            m = re.search(r'["\']?BOHR_123_API_KEY["\']?\s*[:=]\s*["\']?([^"\'\n,}\s#]+)', text)
            if m:
                return m.group(1)
    raise RuntimeError('BOHR_123_API_KEY not found in DSH credential files')


def _http_post(url: str, payload: dict, timeout: int = 240) -> dict:
    key = load_api_key()
    data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(url, data=data, method='POST', headers={
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', errors='ignore')[:600]
        raise RuntimeError(f'HTTP {e.code} on {url}: {body}')


def _download_to_bytes(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=120) as r:
        return r.read()


def _extract_image_bytes(resp: dict) -> bytes:
    # OpenAI images API: {"data":[{"b64_json":...} or {"url":...}]}
    data = resp.get('data')
    if isinstance(data, list) and data:
        item = data[0]
        if isinstance(item, dict):
            if item.get('b64_json'):
                return base64.b64decode(item['b64_json'])
            if item.get('url'):
                return _download_to_bytes(item['url'])
    # Chat completions multimodal / markdown image url fallback
    choices = resp.get('choices') or []
    if choices:
        msg = choices[0].get('message') or {}
        content = msg.get('content')
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict):
                    if part.get('type') == 'image_url':
                        u = (part.get('image_url') or {}).get('url', '')
                        if u.startswith('data:image'):
                            return base64.b64decode(u.split(',', 1)[1])
                        if u.startswith('http'):
                            return _download_to_bytes(u)
                    if isinstance(part.get('image_url'), str) and part['image_url'].startswith('http'):
                        return _download_to_bytes(part['image_url'])
        if isinstance(content, str):
            m = re.search(r'!\[[^\]]*\]\((https?://[^)\s]+)\)', content)
            if m:
                return _download_to_bytes(m.group(1))
            m2 = re.search(r'(https?://[^\s)"\'<>]+\.(?:png|jpg|jpeg|webp)[^\s)"\'<>]*)', content, re.I)
            if m2:
                return _download_to_bytes(m2.group(1))
    raise RuntimeError('Could not extract image bytes from response keys: ' + str(list(resp.keys()))[:200] + ' snippet=' + json.dumps(resp, ensure_ascii=False)[:500])


def generate_image(model: str, prompt: str, out_path: str, size: str = '1024x1024', extra: dict | None = None, image_refs: list[str] | None = None) -> str:
    """Generate image via Bohrium model gateway. Saves PNG/JPEG bytes to out_path."""
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    extra = extra or {}

    # Try /images/generations first (OpenAI-compatible image API)
    payload = {'model': model, 'prompt': prompt, 'n': 1, **extra}
    if size:
        payload['size'] = size
    if image_refs:
        payload['image'] = image_refs

    errors = []
    for sz_try in [size, '1K', None]:
        p = dict(payload)
        if sz_try:
            p['size'] = sz_try
        else:
            p.pop('size', None)
        try:
            resp = _http_post(f'{BASE_URL}/images/generations', p, timeout=300)
            b = _extract_image_bytes(resp)
            Path(out_path).write_bytes(b)
            return f'OK images/generations {model} -> {out_path} ({len(b)//1024}KB)'
        except Exception as e:
            errors.append(str(e)[:300])

    # Fallback: multipart /images/edits if local file paths provided
    if image_refs:
        import uuid
        for ref in image_refs[:1]:
            if not os.path.isfile(ref) and not ref.startswith('data:image'):
                continue
            boundary = '----PIGBoundary' + uuid.uuid4().hex
            body = bytearray()
            def add_field(name, val):
                body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
                body.extend(str(val).encode('utf-8') + b'\r\n')
            add_field('model', model)
            add_field('prompt', prompt)
            if size:
                add_field('size', size)
            img_bytes = base64.b64decode(ref.split(',', 1)[1]) if ref.startswith('data:image') else Path(ref).read_bytes()
            body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="ref.png"\r\nContent-Type: image/png\r\n\r\n'.encode())
            body.extend(img_bytes + b'\r\n')
            body.extend(f'--{boundary}--\r\n'.encode())
            req = urllib.request.Request(f'{BASE_URL}/images/edits', data=bytes(body), method='POST', headers={
                'Authorization': 'Bearer ' + load_api_key(),
                'Content-Type': f'multipart/form-data; boundary={boundary}',
            })
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    resp = json.loads(r.read().decode('utf-8'))
                b = _extract_image_bytes(resp)
                Path(out_path).write_bytes(b)
                return f'OK images/edits {model} -> {out_path} ({len(b)//1024}KB)'
            except Exception as e:
                errors.append('images/edits multipart: ' + str(e)[:300])

    # Fallback: /chat/completions multimodal generation
    try:
        cp = {
            'model': model,
            'messages': [{'role': 'user', 'content': prompt}],
            **extra,
        }
        resp = _http_post(f'{BASE_URL}/chat/completions', cp, timeout=300)
        b = _extract_image_bytes(resp)
        Path(out_path).write_bytes(b)
        return f'OK chat/completions {model} -> {out_path} ({len(b)//1024}KB)'
    except Exception as e:
        errors.append('chat fallback: ' + str(e)[:300])
    raise RuntimeError('All generation attempts failed:\n' + '\n'.join(errors[:6]))


if __name__ == '__main__':
    import sys
    model = sys.argv[1]
    prompt = sys.argv[2]
    out = sys.argv[3]
    sz = sys.argv[4] if len(sys.argv) > 4 else '1024x1024'
    print(generate_image(model, prompt, out, sz))
