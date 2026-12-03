"""In-memory task storage. A module-level list is the only data store."""

from threading import Lock
from typing import Any

from fastapi import HTTPException, status

tasks: list[dict[str, Any]] = []
_next_id = 1
_lock = Lock()


def _find(task_id: int) -> dict[str, Any]:
    for task in tasks:
        if task["id"] == task_id:
            return task
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"Task {task_id} not found.",
    )


def list_tasks() -> list[dict[str, Any]]:
    return tasks


def create_task(title: str, done: bool = False) -> dict[str, Any]:
    global _next_id
    with _lock:
        task = {"id": _next_id, "title": title, "done": done}
        _next_id += 1
        tasks.append(task)
    return task


def replace_task(task_id: int, title: str, done: bool) -> dict[str, Any]:
    with _lock:
        task = _find(task_id)
        task["title"] = title
        task["done"] = done
    return task


def update_task(
    task_id: int, title: str | None = None, done: bool | None = None
) -> dict[str, Any]:
    with _lock:
        task = _find(task_id)
        if title is not None:
            task["title"] = title
        if done is not None:
            task["done"] = done
    return task


def delete_task(task_id: int) -> dict[str, str]:
    with _lock:
        task = _find(task_id)
        tasks.remove(task)
    return {"message": f"Task {task_id} deleted."}
