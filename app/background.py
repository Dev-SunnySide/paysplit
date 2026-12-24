from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor, wait

log = logging.getLogger("paysplit.background")


class BackgroundTasks:
    """Fire-and-forget work (e.g. dispatching transfers after a webhook was acknowledged), tracked so
    shutdown and tests can wait for it. The scheduler re-runs anything lost in a crash."""

    def __init__(self, workers: int = 4):
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="bg")
        self._pending: set[Future] = set()
        self._lock = threading.Lock()

    def run(self, name: str, fn: Callable[[], object]) -> None:
        def wrapped() -> None:
            try:
                fn()
            except Exception:
                log.exception("background task failed: %s", name)

        fut = self._pool.submit(wrapped)
        with self._lock:
            self._pending.add(fut)
        fut.add_done_callback(self._done)

    def _done(self, fut: Future) -> None:
        with self._lock:
            self._pending.discard(fut)

    def drain(self, timeout: float = 60) -> None:
        """Waits until no background work is left (tasks may enqueue more tasks)."""
        while True:
            with self._lock:
                pending = list(self._pending)
            if not pending:
                return
            wait(pending, timeout=timeout)

    def shutdown(self) -> None:
        self.drain()
        self._pool.shutdown(wait=True)
