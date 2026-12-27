import ctypes
import os
import sys
import time
import wave
from ctypes import wintypes

WAVE_MAPPER = 0xFFFFFFFF
CALLBACK_FUNCTION = 0x00030000
MM_WIM_DATA = 0x03C0
BUFFERS = 4
BUFFER_SIZE = 3200
SAMPLE_RATE = 16000
BYTES_PER_SECOND = 32000


class WAVEFORMATEX(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("wFormatTag", wintypes.WORD),
        ("nChannels", wintypes.WORD),
        ("nSamplesPerSec", wintypes.DWORD),
        ("nAvgBytesPerSec", wintypes.DWORD),
        ("nBlockAlign", wintypes.WORD),
        ("wBitsPerSample", wintypes.WORD),
        ("cbSize", wintypes.WORD),
    ]


class WAVEHDR(ctypes.Structure):
    _fields_ = [
        ("lpData", ctypes.c_void_p),
        ("dwBufferLength", wintypes.DWORD),
        ("dwBytesRecorded", wintypes.DWORD),
        ("dwUser", ctypes.c_size_t),
        ("dwFlags", wintypes.DWORD),
        ("dwLoops", wintypes.DWORD),
        ("lpNext", ctypes.c_void_p),
        ("reserved", ctypes.c_size_t),
    ]


WaveInProc = ctypes.WINFUNCTYPE(
    None,
    ctypes.c_void_p,
    ctypes.c_uint,
    ctypes.c_void_p,
    ctypes.POINTER(WAVEHDR),
    ctypes.c_void_p,
)

winmm = ctypes.WinDLL("winmm")
winmm.waveInOpen.argtypes = [
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.c_uint,
    ctypes.POINTER(WAVEFORMATEX),
    WaveInProc,
    ctypes.c_void_p,
    ctypes.c_uint,
]
winmm.waveInOpen.restype = ctypes.c_uint
winmm.waveInPrepareHeader.argtypes = [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), ctypes.c_uint]
winmm.waveInPrepareHeader.restype = ctypes.c_uint
winmm.waveInUnprepareHeader.argtypes = [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), ctypes.c_uint]
winmm.waveInUnprepareHeader.restype = ctypes.c_uint
winmm.waveInAddBuffer.argtypes = [ctypes.c_void_p, ctypes.POINTER(WAVEHDR), ctypes.c_uint]
winmm.waveInAddBuffer.restype = ctypes.c_uint
winmm.waveInStart.argtypes = [ctypes.c_void_p]
winmm.waveInStart.restype = ctypes.c_uint
winmm.waveInStop.argtypes = [ctypes.c_void_p]
winmm.waveInStop.restype = ctypes.c_uint
winmm.waveInReset.argtypes = [ctypes.c_void_p]
winmm.waveInReset.restype = ctypes.c_uint
winmm.waveInClose.argtypes = [ctypes.c_void_p]
winmm.waveInClose.restype = ctypes.c_uint


def main():
    if len(sys.argv) < 3:
        print("ERROR: 用法: record.py <输出wav> <停止标记文件> [最大秒数]", file=sys.stderr)
        return 2

    output_path = sys.argv[1]
    stop_path = sys.argv[2]
    max_seconds = int(sys.argv[3]) if len(sys.argv) > 3 else 300
    if max_seconds <= 0:
        max_seconds = 300
    header_size = ctypes.sizeof(WAVEHDR)

    handle = ctypes.c_void_p()
    wf = wave.open(output_path, "wb")
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(SAMPLE_RATE)

    stopping = [False]
    callback_errors = []

    def on_wavein(hwi, msg, instance, header_ptr, param2):
        if msg != MM_WIM_DATA or stopping[0] or not header_ptr:
            return
        try:
            header = header_ptr.contents
            if header.dwBytesRecorded:
                data = ctypes.string_at(header.lpData, header.dwBytesRecorded)
                wf.writeframesraw(data)
            if not stopping[0]:
                header.dwFlags = header.dwFlags & ~1
                header.dwBytesRecorded = 0
                result = winmm.waveInAddBuffer(hwi, header_ptr, header_size)
                if result != 0:
                    callback_errors.append(f"waveInAddBuffer={result}")
        except Exception as error:
            callback_errors.append(str(error))

    proc = WaveInProc(on_wavein)
    fmt = WAVEFORMATEX()
    fmt.wFormatTag = 1
    fmt.nChannels = 1
    fmt.nSamplesPerSec = SAMPLE_RATE
    fmt.nAvgBytesPerSec = BYTES_PER_SECOND
    fmt.nBlockAlign = 2
    fmt.wBitsPerSample = 16
    fmt.cbSize = 0

    buffers = []
    headers = []
    prepared = []
    try:
        result = winmm.waveInOpen(ctypes.byref(handle), WAVE_MAPPER, ctypes.byref(fmt), proc, None, CALLBACK_FUNCTION)
        if result != 0:
            raise RuntimeError(f"无法打开默认麦克风 (waveInOpen={result})")

        for _ in range(BUFFERS):
            buffer = ctypes.create_string_buffer(BUFFER_SIZE)
            buffers.append(buffer)
            header = WAVEHDR()
            header.lpData = ctypes.cast(buffer, ctypes.c_void_p)
            header.dwBufferLength = BUFFER_SIZE
            headers.append(header)
            result = winmm.waveInPrepareHeader(handle, ctypes.byref(header), header_size)
            if result != 0:
                raise RuntimeError(f"初始化录音缓冲区失败 (waveInPrepareHeader={result})")
            prepared.append(header)
            result = winmm.waveInAddBuffer(handle, ctypes.byref(header), header_size)
            if result != 0:
                raise RuntimeError(f"挂载录音缓冲区失败 (waveInAddBuffer={result})")

        result = winmm.waveInStart(handle)
        if result != 0:
            raise RuntimeError(f"启动录音失败 (waveInStart={result})")

        print("READY", flush=True)
        started = time.monotonic()
        max_bytes = max_seconds * BYTES_PER_SECOND
        while not os.path.exists(stop_path):
            if time.monotonic() - started >= max_seconds:
                break
            if wf.tell() >= max_bytes:
                break
            if callback_errors:
                raise RuntimeError("写入录音数据失败: " + callback_errors[0])
            time.sleep(0.03)
    finally:
        stopping[0] = True
        if handle:
            try:
                winmm.waveInStop(handle)
            except Exception:
                pass
            try:
                winmm.waveInReset(handle)
            except Exception:
                pass
            time.sleep(0.12)
            for header in prepared:
                try:
                    winmm.waveInUnprepareHeader(handle, ctypes.byref(header), header_size)
                except Exception:
                    pass
            try:
                winmm.waveInClose(handle)
            except Exception:
                pass
        try:
            wf.close()
        except Exception:
            pass

    if callback_errors:
        print("ERROR: " + callback_errors[0], file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
