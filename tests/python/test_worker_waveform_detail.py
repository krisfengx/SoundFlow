"""Waveform detail blocks: validation, error paths and the per-block resolution contract."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:  # The detail blocks are built from numpy/soundfile; skip the audio cases without them.
    import numpy as np
    import soundfile as sf

    HAS_AUDIO_STACK = True
except Exception:  # pragma: no cover - environment probe
    np = None  # type: ignore[assignment]
    sf = None  # type: ignore[assignment]
    HAS_AUDIO_STACK = False

if __package__:
    from . import _bootstrap as _worker_test_bootstrap  # noqa: F401
else:
    import _bootstrap as _worker_test_bootstrap  # noqa: F401

import worker_audio


def _run_peaks(payload: dict) -> tuple[int, list[tuple[str, dict]]]:
    """Runs cmd_waveform_peaks with the worker protocol events captured."""
    events: list[tuple[str, dict]] = []

    def fake_emit(event_type: str, data=None, **_kwargs) -> None:
        events.append((event_type, data if isinstance(data, dict) else {}))

    def fake_emit_error(code: str, message: str, detail=None, **_kwargs) -> int:
        events.append(('error', {'code': code, 'message': message, 'detail': detail}))
        return 1

    with mock.patch.object(worker_audio, 'emit', side_effect=fake_emit), \
         mock.patch.object(worker_audio, 'emit_error', side_effect=fake_emit_error):
        code = worker_audio.cmd_waveform_peaks(payload)
    return code, events


class WaveformDetailValidationTests(unittest.TestCase):
    def test_detail_blocks_must_be_a_list(self) -> None:
        code, events = _run_peaks({'path': 'audio.wav', 'detailBlocks': '0,1'})
        self.assertNotEqual(code, 0)
        self.assertEqual(events[-1][0], 'error')
        self.assertEqual(events[-1][1]['message'], 'Invalid waveform detail blocks')

    def test_detail_blocks_reject_more_than_the_request_limit(self) -> None:
        indexes = list(range(worker_audio.MAX_DETAIL_BLOCKS_PER_REQUEST + 1))
        code, events = _run_peaks({'path': 'audio.wav', 'detailBlocks': indexes})
        self.assertNotEqual(code, 0)
        self.assertEqual(events[-1][0], 'error')

    def test_detail_blocks_reject_negative_indexes(self) -> None:
        code, events = _run_peaks({'path': 'audio.wav', 'detailBlocks': [0, -1]})
        self.assertNotEqual(code, 0)
        self.assertEqual(events[-1][0], 'error')

    def test_detail_blocks_reject_booleans(self) -> None:
        code, events = _run_peaks({'path': 'audio.wav', 'detailBlocks': [True]})
        self.assertNotEqual(code, 0)
        self.assertEqual(events[-1][0], 'error')

    def test_detail_blocks_reject_floats(self) -> None:
        code, events = _run_peaks({'path': 'audio.wav', 'detailBlocks': [1.5]})
        self.assertNotEqual(code, 0)
        self.assertEqual(events[-1][0], 'error')

    def test_missing_file_reports_an_error_instead_of_raising(self) -> None:
        with tempfile.TemporaryDirectory() as temp_value:
            missing = Path(temp_value) / 'missing.wav'
            code, events = _run_peaks({'path': str(missing), 'detailBlocks': [0]})
        self.assertNotEqual(code, 0)
        self.assertEqual(events[-1][0], 'error')
        self.assertEqual(events[-1][1]['code'], 'WAVEFORM_PEAKS_FAILED')

    def test_detail_requests_never_write_the_peaks_cache(self) -> None:
        with tempfile.TemporaryDirectory() as temp_value:
            cache_dir = Path(temp_value) / 'peaks'
            cache_dir.mkdir()
            code, _events = _run_peaks({
                'path': str(Path(temp_value) / 'missing.wav'),
                'cacheDir': str(cache_dir),
                'detailBlocks': [0, 1],
            })
            self.assertNotEqual(code, 0)
            self.assertEqual(list(cache_dir.iterdir()), [])


@unittest.skipUnless(HAS_AUDIO_STACK, 'numpy and soundfile are required to build test audio')
class WaveformDetailBlockTests(unittest.TestCase):
    def test_blocks_hold_finer_peaks_and_stop_at_the_end_of_the_file(self) -> None:
        with tempfile.TemporaryDirectory() as temp_value:
            source = Path(temp_value) / 'one-second.wav'
            samples = (np.sin(np.arange(48000) * 2 * np.pi * 440 / 48000) * 0.5).astype(np.float32)
            sf.write(source, samples, 48000, subtype='FLOAT')

            code, events = _run_peaks({'path': str(source), 'detailBlocks': [0, 9]})
            self.assertEqual(code, 0)
            event, payload = events[-1]
            self.assertEqual(event, 'waveform_peaks')
            self.assertEqual(payload['blockSeconds'], worker_audio.DETAIL_BLOCK_SECONDS)
            self.assertEqual(payload['pointsPerSecond'], worker_audio.DETAIL_POINTS_PER_SECOND)
            blocks = payload['blocks']
            self.assertEqual(sorted(blocks), ['0'])
            # One second of a four second block keeps its true length: a quarter of the points.
            per_block_points = worker_audio.DETAIL_BLOCK_SECONDS * worker_audio.DETAIL_POINTS_PER_SECOND
            self.assertEqual(len(blocks['0']), 1)
            self.assertEqual(len(blocks['0'][0]), per_block_points // worker_audio.DETAIL_BLOCK_SECONDS)
            self.assertAlmostEqual(max(blocks['0'][0]), 0.5, places=2)

    def test_duplicate_indexes_are_measured_once(self) -> None:
        with tempfile.TemporaryDirectory() as temp_value:
            source = Path(temp_value) / 'one-second.wav'
            sf.write(source, np.zeros(48000, dtype=np.float32), 48000, subtype='FLOAT')
            with mock.patch.object(
                worker_audio, '_waveform_detail_blocks', wraps=worker_audio._waveform_detail_blocks
            ) as detail:
                _code, _events = _run_peaks({'path': str(source), 'detailBlocks': [0, 0, 7, 7]})
            self.assertEqual(detail.call_args.args[1], [0, 7])

    def test_overview_response_keeps_its_shape(self) -> None:
        with tempfile.TemporaryDirectory() as temp_value:
            source = Path(temp_value) / 'one-second.wav'
            cache_dir = Path(temp_value) / 'peaks'
            sf.write(source, np.zeros(48000, dtype=np.float32), 48000, subtype='FLOAT')
            code, events = _run_peaks({'path': str(source), 'cacheDir': str(cache_dir), 'resolution': 800})
            self.assertEqual(code, 0)
            event, payload = events[-1]
            self.assertEqual(event, 'waveform_peaks')
            self.assertEqual(
                sorted(payload),
                sorted(['path', 'peaksPath', 'peaks', 'channelPeaks', 'resolution',
                        'duration', 'sampleRate', 'channels']),
            )
            self.assertNotIn('blocks', payload)
            self.assertEqual(len(list(cache_dir.glob('*.json'))), 1)


if __name__ == '__main__':
    unittest.main()
