"""Async auxiliary facade: pipe reads and process cleanup stay off the event loop."""

import asyncio
import contextlib
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import threading
from types import SimpleNamespace

_END = object()
_CONTROL_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="xratu-control")


async def control(function, *args, **kwargs):
    return await asyncio.get_running_loop().run_in_executor(_CONTROL_EXECUTOR, partial(function, *args, **kwargs))


class Call:
    def __init__(self):
        self.cancelled = threading.Event()
        self.requests = []

    def ready(self, request):
        self.requests.append(request)
        if self.cancelled.is_set():
            request.cancel()

    def cancel(self):
        self.cancelled.set()
        for request in self.requests:
            request.cancel()

    async def run(self, function, *args, **kwargs):
        worker = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))
        try:
            return await asyncio.shield(worker)
        except asyncio.CancelledError:
            # Cancellation itself may wait for a pipe or request lock.
            dispatch = asyncio.create_task(control(self.cancel))
            # The request thread owns its descriptors and reaps its own helper.
            with contextlib.suppress(Exception):
                await asyncio.wait_for(asyncio.gather(asyncio.shield(dispatch), asyncio.shield(worker)), 8)
            raise


class Stream:
    def __init__(self, iterator, call):
        self.iterator, self.call = iterator, call
        self.lock = threading.Lock()
        self.closed = False
        self.reading = False

    def __aiter__(self):
        return self

    def _next(self):
        with self.lock:
            if self.closed:
                return _END
            if self.reading:
                raise RuntimeError("Another stream read is already running")
            self.reading = True
        try:
            return next(self.iterator, _END)
        finally:
            with self.lock:
                self.reading = False
                if self.closed:
                    self.iterator.close()

    async def __anext__(self):
        value = await self.call.run(self._next)
        if value is _END:
            raise StopAsyncIteration
        return value

    async def aclose(self):
        def close():
            with self.lock:
                self.closed = True
                if not self.reading:
                    self.iterator.close()
        async def shutdown():
            try:
                await control(close)
            finally:
                await control(self.call.cancel)
        await asyncio.wait_for(asyncio.shield(asyncio.create_task(shutdown())), 8)

    async def close(self):
        await self.aclose()


class AsyncXratuClient:
    def __init__(self, sync_client):
        self.sync_client = sync_client
        self.api_key, self.base_url = sync_client.api_key, sync_client.base_url
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    @property
    def is_closed(self):
        return self.sync_client.is_closed

    async def create(self, **kwargs):
        call = Call()
        result = await call.run(self.sync_client.create, _on_request=call.ready, **kwargs)
        return Stream(result, call) if kwargs.get('stream') else result

    def cancel(self):
        return asyncio.create_task(control(self.sync_client.cancel))

    async def close(self):
        await asyncio.wait_for(asyncio.shield(asyncio.create_task(control(self.sync_client.close))), 8)
