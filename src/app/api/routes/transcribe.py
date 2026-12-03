from fastapi import APIRouter, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool

from src.app.schemas.voice import TranscribeFlowResponse
from src.app.services.instruction_service import (
    execute_instruction,
    route_instruction,
    transcribe_audio,
)
from src.app.utils.language import normalize_transcription_language

router = APIRouter(tags=["transcribe"])


@router.get("/")
async def healthcheck() -> dict[str, str]:
    return {"status": "ok"}


@router.post("/transcribe", response_model=TranscribeFlowResponse)
async def transcribe_and_run_flow(request: Request) -> TranscribeFlowResponse:
    """Accepts multipart audio (`file`, optional `language`) or JSON `{"transcription": ...}`."""
    content_type = request.headers.get("content-type", "")

    if content_type.startswith("application/json"):
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid JSON body.") from exc
        text = (body.get("transcription") if isinstance(body, dict) else None) or ""
        text = str(text).strip()
        if not text:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Missing 'transcription'.")
    elif content_type.startswith("multipart/form-data"):
        form = await request.form()
        upload = form.get("file")
        if upload is None or not hasattr(upload, "read"):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Missing audio 'file' field.")
        data = await upload.read()
        if not data:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Uploaded audio is empty.")
        language = normalize_transcription_language(form.get("language"))
        text = await run_in_threadpool(
            transcribe_audio, upload.filename or "command.webm", data, language
        )
    else:
        raise HTTPException(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            "Send multipart/form-data audio or a JSON transcription.",
        )

    instruction = await run_in_threadpool(route_instruction, text)
    result = await run_in_threadpool(execute_instruction, instruction)
    return TranscribeFlowResponse(transcription=text, instruction=instruction, result=result)
