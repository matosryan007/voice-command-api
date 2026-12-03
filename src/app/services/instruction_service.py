"""Groq-backed routing (text -> HTTP request JSON), execution, and speech-to-text."""

import json
import re
from typing import Any

from fastapi import HTTPException, status
from groq import Groq

from src.app.core.config import get_settings
from src.app.schemas.voice import (
    InstructionPayload,
    TaskCreate,
    TaskReplace,
    TaskUpdate,
)
from src.app.services import task_store

_TASK_PATH = re.compile(r"^/tasks/(\d+)/?$")
_ALLOWED = {"GET", "POST", "PUT", "PATCH", "DELETE"}

SYSTEM_PROMPT = """You translate a user's spoken to-do command into ONE HTTP request \
for a task API. Respond with ONLY a JSON object: \
{"endpoint": string, "method": string, "params": object}

The API:
- GET    /tasks             list all tasks. params: {}
- POST   /tasks             create a task. params: {"title": string, "done": boolean (optional)}
- PUT    /tasks/{id}        replace a task. params: {"title": string, "done": boolean}
- PATCH  /tasks/{id}        update a task. params: {"title"?: string, "done"?: boolean}
- DELETE /tasks/{id}        delete a task. params: {}

Rules:
- Put the numeric id directly in the endpoint, e.g. "/tasks/3". Never use "{id}".
- The user's current tasks are provided below. Match a spoken reference \
(by title or by number) to the correct id.
- "Complete / finish / check off X" -> PATCH {"done": true}. "Undo / reopen X" -> PATCH {"done": false}.
- "Rename X to Y" -> PATCH {"title": "Y"}.
- For new tasks, write a clean, capitalized title without filler words \
("add buy groceries to my list" -> "Buy groceries").
- "Replace / overwrite task N with Y" -> PUT with both "title" and "done" (keep the current done value unless told otherwise).
- Strip filler words and hesitations ("uh", "um", "please") from titles.
- Keep titles in the language the user spoke.
- If the user refers to a task that is not in the current task list, still target that action but use id 0 ("/tasks/0") so the API reports it as not found. Never guess another task's id.
- The API handles exactly ONE task per request. If the command cannot be a single request (bulk actions like "clear the list" or "mark everything as done", questions, small talk, or anything unrelated to tasks), do NOT act on a single task: respond with GET /tasks.
- Always output exactly one JSON object (never an array), JSON only, no prose."""


def _client() -> Groq:
    settings = get_settings()
    return Groq(api_key=settings.groq_api_key, timeout=settings.request_timeout_seconds)


def transcribe_audio(filename: str, data: bytes, language: str | None) -> str:
    settings = get_settings()
    kwargs: dict[str, Any] = {
        "file": (filename, data),
        "model": settings.groq_transcription_model,
        "temperature": 0,
    }
    if language:
        kwargs["language"] = language
    try:
        result = _client().audio.transcriptions.create(**kwargs)
    except Exception as exc:  # noqa: BLE001 - surface provider errors as 502
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Transcription failed: {exc}",
        ) from exc
    text = (getattr(result, "text", "") or "").strip()
    if not text:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="No speech detected in the audio.",
        )
    return text


def route_instruction(transcription: str) -> InstructionPayload:
    """Ask Groq which request the transcription maps to. Does NOT execute it."""
    settings = get_settings()
    current = json.dumps(task_store.list_tasks())
    kwargs: dict[str, Any] = {
        "model": settings.groq_model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": f"{SYSTEM_PROMPT}\n\nCurrent tasks: {current}"},
            {"role": "user", "content": transcription},
        ],
    }
    if "gpt-oss" in settings.groq_model:
        kwargs["reasoning_effort"] = "low"  # routing needs no deep reasoning; avoids empty output

    try:
        data = _request_json(kwargs)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Groq returned invalid JSON.",
        ) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Instruction routing failed: {exc}",
        ) from exc

    try:
        payload = InstructionPayload.model_validate(data)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Groq response did not match the instruction schema: {exc}",
        ) from exc

    payload.method = payload.method.upper()
    payload.endpoint = payload.endpoint.strip()
    if payload.method not in _ALLOWED:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Unsupported method '{payload.method}'.",
        )
    return payload


def _request_json(kwargs: dict[str, Any], attempts: int = 2) -> Any:
    """Call Groq and parse JSON, retrying once if the model returns empty/invalid JSON."""
    last: Exception | None = None
    for _ in range(attempts):
        try:
            completion = _client().chat.completions.create(**kwargs)
            return json.loads(completion.choices[0].message.content or "")
        except json.JSONDecodeError as exc:
            last = exc
        except Exception as exc:  # noqa: BLE001
            if "json_validate_failed" not in str(exc):
                raise
            last = exc
    assert last is not None
    raise last


def execute_instruction(instruction: InstructionPayload) -> Any:
    """Run the routed request against the in-memory store."""
    endpoint, method, params = instruction.endpoint, instruction.method, instruction.params

    if endpoint.rstrip("/") == "/tasks":
        if method == "GET":
            return task_store.list_tasks()
        if method == "POST":
            body = _validate(TaskCreate, params)
            return task_store.create_task(body.title, body.done)
        raise _bad(instruction)

    match = _TASK_PATH.match(endpoint)
    if match:
        task_id = int(match.group(1))
        if method == "PUT":
            body = _validate(TaskReplace, params)
            return task_store.replace_task(task_id, body.title, body.done)
        if method == "PATCH":
            body = _validate(TaskUpdate, params)
            return task_store.update_task(task_id, body.title, body.done)
        if method == "DELETE":
            return task_store.delete_task(task_id)

    raise _bad(instruction)


def _validate(model: type, params: dict[str, Any]) -> Any:
    try:
        return model.model_validate(params)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Invalid params for this action: {exc}",
        ) from exc


def _bad(instruction: InstructionPayload) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        detail=f"Could not map {instruction.method} {instruction.endpoint} to a task action.",
    )
