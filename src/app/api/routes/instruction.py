from fastapi import APIRouter
from fastapi.concurrency import run_in_threadpool

from src.app.schemas.voice import InstructionPayload, InstructionRequest
from src.app.services.instruction_service import route_instruction as route_text

router = APIRouter(tags=["instruction"])


@router.post("/instruction", response_model=InstructionPayload)
async def route_instruction(payload: InstructionRequest) -> InstructionPayload:
    """Text in, routing JSON out. Nothing is executed here."""
    return await run_in_threadpool(route_text, payload.transcription)
