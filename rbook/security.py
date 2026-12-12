import base64
import ipaddress
import os
import secrets
import socket
from typing import List
from urllib.parse import urlparse

from fastapi import Request
from fastapi.responses import JSONResponse, Response
from starlette.middleware.base import BaseHTTPMiddleware

import rbook.constants as C


def _is_blocked_ip(ip_obj: ipaddress._BaseAddress, allow_loopback: bool) -> bool:
    if ip_obj.is_link_local or ip_obj.is_unspecified or ip_obj.is_multicast:
        return True
    if ip_obj.is_loopback and not allow_loopback:
        return True
    return False


def validate_peer_sync_url(raw_url: str) -> str:
    """
    校验对端同步 URL，阻断 file:// 等非 HTTP(S) 协议以及环回/链路本地元数据地址 (SSRF 防护)。
    明确放行 Tailscale (100.64.0.0/10)、局域网私有 IP 与公网地址。
    """
    if not isinstance(raw_url, str):
        raise ValueError("对端同步 URL 格式无效")
    cleaned = raw_url.strip().rstrip("/")
    if not cleaned:
        return ""

    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https"):
        raise ValueError("对端同步 URL 仅支持 http:// 或 https:// 协议")
    if not parsed.netloc or not parsed.hostname:
        raise ValueError("对端同步 URL 缺少有效主机名")

    host = parsed.hostname.strip().lower()
    allow_loopback = os.environ.get("RBOOK_ALLOW_LOCALHOST_SYNC", "") == "1"
    if host == "localhost" and not allow_loopback:
        raise ValueError("禁止将本机 localhost 设为对端同步地址")

    try:
        ip_literal = ipaddress.ip_address(host)
    except ValueError:
        ip_literal = None

    if ip_literal is not None:
        if _is_blocked_ip(ip_literal, allow_loopback):
            raise ValueError("禁止同步到本机环回或链路本地地址")
    else:
        port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise ValueError(f"无法解析对端同步主机名：{exc}")
        for info in infos:
            addr_str = info[4][0]
            try:
                ip_resolved = ipaddress.ip_address(addr_str.split("%")[0])
            except ValueError:
                continue
            if _is_blocked_ip(ip_resolved, allow_loopback):
                raise ValueError("禁止同步到本机环回或链路本地地址")

    clean_path = parsed.path.rstrip("/")
    return f"{parsed.scheme.lower()}://{parsed.netloc}{clean_path}"


def parse_cors_origins() -> List[str]:
    raw = os.environ.get("RBOOK_CORS_ORIGINS", "").strip()
    if not raw:
        return []
    origins = [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]
    return [o for o in origins if o != "*"]


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        if request.url.path.startswith("/static/vendor/fonts/") and request.url.path.endswith(".woff2"):
            response.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
        return response


class OptionalAuthMiddleware(BaseHTTPMiddleware):
    """
    可选访问控制：仅当设置了环境变量 RBOOK_BASIC_AUTH (user:pass) 或 RBOOK_AUTH_TOKEN 时启用。
    默认未配置时零开销放行，保持原有即开即用体验。
    """

    async def dispatch(self, request: Request, call_next):
        basic_cfg = os.environ.get("RBOOK_BASIC_AUTH", "").strip()
        token_cfg = os.environ.get("RBOOK_AUTH_TOKEN", "").strip()

        if not basic_cfg and not token_cfg:
            return await call_next(request)

        # 允许浏览器图标与 manifest 预检
        path = request.url.path
        if path in ("/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/static/manifest.json"):
            return await call_next(request)

        if token_cfg:
            auth_hdr = request.headers.get("authorization", "")
            x_token = request.headers.get("x-rbook-token", "")
            bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
            if (bearer and secrets.compare_digest(bearer, token_cfg)) or (
                x_token and secrets.compare_digest(x_token, token_cfg)
            ):
                return await call_next(request)

        if basic_cfg and ":" in basic_cfg:
            auth_hdr = request.headers.get("authorization", "")
            if auth_hdr.lower().startswith("basic "):
                try:
                    decoded = base64.b64decode(auth_hdr[6:].strip()).decode("utf-8", errors="strict")
                    if secrets.compare_digest(decoded, basic_cfg):
                        return await call_next(request)
                except Exception:
                    pass
            return Response(
                content="Authentication required",
                status_code=401,
                headers={"WWW-Authenticate": 'Basic realm="R-Book"'},
            )

        if token_cfg and path.startswith("/api/"):
            return JSONResponse({"detail": "Unauthorized"}, status_code=401)

        if basic_cfg:
            return Response(
                content="Authentication required",
                status_code=401,
                headers={"WWW-Authenticate": 'Basic realm="R-Book"'},
            )

        return await call_next(request)
