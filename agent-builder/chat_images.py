"""Move bounded image outputs from Agno to TackUI's private chat storage."""

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from hashlib import sha256

from ag_ui.core import CustomEvent
from agno.media import Image
from agno.models.response import ModelResponse
from agno.run.agent import RunCompletedEvent, RunContentEvent, ToolCallCompletedEvent

WIRE_EVENT = "tackui.generated_image_bytes"
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_RUN_BYTES = 20 * 1024 * 1024


def _image_mime(content: bytes) -> str | None:
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if content.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if content.startswith(b"RIFF") and content[8:12] == b"WEBP":
        return "image/webp"
    return None


class ChatImages:
    def __init__(self):
        self._images: dict[bytes, tuple[str, bytes]] = {}
        self._size = 0
        self._omitted = False

    def collect(self, chunk):
        if isinstance(chunk, RunContentEvent):
            images = [chunk.image] if chunk.image else []
        elif isinstance(chunk, (RunCompletedEvent, ToolCallCompletedEvent)):
            images = chunk.images or []
        else:
            return

        for image in images:
            content = image.content
            if not isinstance(content, bytes) or not content or len(content) > MAX_IMAGE_BYTES:
                self._omitted = True
                continue
            mime = _image_mime(content)
            if not mime:
                self._omitted = True
                continue
            fingerprint = sha256(content).digest()
            if fingerprint in self._images:
                continue
            if len(self._images) >= 4 or self._size + len(content) > MAX_RUN_BYTES:
                self._omitted = True
                continue
            self._images[fingerprint] = (mime, content)
            self._size += len(content)

    def events(self):
        for mime, content in self._images.values():
            yield CustomEvent(name=WIRE_EVENT, value={"mime": mime, "data": b64encode(content).decode("ascii")})
        if self._omitted:
            yield CustomEvent(name=WIRE_EVENT, value={"unavailable": True})


def native_image_attrs(provider: str, model_id: str, attrs: dict) -> dict:
    gemini_id = model_id.removeprefix("google/")
    is_gemini_image = gemini_id.startswith("gemini-") and (
        gemini_id.endswith(("-image", "-image-preview")) or gemini_id.startswith("gemini-nano-banana-")
    )
    if is_gemini_image and provider == "google-gemini":
        return {"response_modalities": ["TEXT", "IMAGE"], **attrs}
    if is_gemini_image and provider == "openrouter" and model_id.startswith("google/"):
        return {**attrs, "extra_body": {"modalities": ["text", "image"], **(attrs.get("extra_body") or {})}}
    return attrs


def _responses_image(item) -> Image | None:
    result = getattr(item, "result", None)
    if item.type != "image_generation_call" or not isinstance(result, str) or len(result) > ((MAX_IMAGE_BYTES + 2) // 3) * 4:
        return None
    try:
        content = b64decode(result, validate=True)
    except (Base64Error, ValueError):
        return None
    mime = _image_mime(content)
    return Image(content=content, mime_type=mime) if mime and len(content) <= MAX_IMAGE_BYTES else None


class ResponsesImageOutput:
    """Read final image items when the Responses image tool is configured."""

    def _parse_provider_response(self, response, **kwargs):
        parsed = super()._parse_provider_response(response, **kwargs)
        images = [image for item in response.output if (image := _responses_image(item)) is not None]
        if images:
            parsed.images = [*(parsed.images or []), *images]
        return parsed

    def _parse_provider_response_delta(self, stream_event, assistant_message, tool_use):
        if stream_event.type == "response.output_item.done" and stream_event.item.type == "image_generation_call":
            image = _responses_image(stream_event.item)
            return ModelResponse(images=[image] if image else None), tool_use
        return super()._parse_provider_response_delta(stream_event, assistant_message, tool_use)
