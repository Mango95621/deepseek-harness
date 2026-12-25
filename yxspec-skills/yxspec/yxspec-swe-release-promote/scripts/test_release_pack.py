import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import release_pack


class TestPack(unittest.TestCase):

    def setUp(self):
        self.tmpdir = Path(tempfile.mkdtemp())
        self.orig_cwd = os.getcwd()
        os.chdir(self.tmpdir)

        fw = self.tmpdir / 'project/source/app_src/_build'
        fw.mkdir(parents=True)
        (fw / 'yx001-ebra7h01_release.zip').write_bytes(b'fake firmware')

        specs = self.tmpdir / 'project/specs'
        specs.mkdir(parents=True)
        (specs / 'SW-SRS-2026-001.md').write_text('# SRS')
        (specs / 'SW-ARCH-2026-001.md').write_text('# ARCH')

        reports = self.tmpdir / 'project/tests/reports'
        reports.mkdir(parents=True)
        (reports / 'SW-UT-MOD-020.md').write_text('# UT')

        static = self.tmpdir / 'project/tests/static/2026-05-04'
        static.mkdir(parents=True)
        (static / 'SESSION-REPORT.md').write_text('# Static')

        rel_dir = self.tmpdir / 'project/releases/v1_20260506'
        rel_dir.mkdir(parents=True)
        self.report = rel_dir / 'release-report.md'
        self.report.write_text('# Release Report')

    def tearDown(self):
        os.chdir(self.orig_cwd)
        shutil.rmtree(self.tmpdir)

    def _pack(self):
        return release_pack.pack(
            version='app-0000-beta0-1.00',
            report=str(self.report),
            out='project/releases',
        )

    def test_produces_zip_file(self):
        zip_path = self._pack()
        self.assertTrue(Path(zip_path).exists())
        self.assertTrue(zip_path.endswith('.zip'))

    def test_zip_contains_report(self):
        zip_path = self._pack()
        with zipfile.ZipFile(zip_path) as zf:
            self.assertIn('release-report.md', zf.namelist())

    def test_zip_contains_firmware(self):
        zip_path = self._pack()
        with zipfile.ZipFile(zip_path) as zf:
            fw = [n for n in zf.namelist() if n.startswith('firmware/')]
        self.assertTrue(len(fw) > 0, 'firmware/ must not be empty')

    def test_zip_contains_specs(self):
        zip_path = self._pack()
        with zipfile.ZipFile(zip_path) as zf:
            specs = [n for n in zf.namelist() if n.startswith('specs/')]
        self.assertTrue(len(specs) > 0)

    def test_zip_contains_tests(self):
        zip_path = self._pack()
        with zipfile.ZipFile(zip_path) as zf:
            tests = [n for n in zf.namelist() if n.startswith('tests/')]
        self.assertTrue(len(tests) > 0)

    def test_no_temp_dir_left(self):
        self._pack()
        temps = list((self.tmpdir / 'project/releases').glob('_*_tmp'))
        self.assertEqual(len(temps), 0, 'temp dir must be cleaned up')

    def test_missing_firmware_exits_1(self):
        shutil.rmtree('project/source/app_src/_build')
        with self.assertRaises(SystemExit) as ctx:
            self._pack()
        self.assertEqual(ctx.exception.code, 1)

    def test_missing_report_exits_2(self):
        with self.assertRaises(SystemExit) as ctx:
            release_pack.pack(
                version='v1',
                report='nonexistent/release-report.md',
                out='project/releases',
            )
        self.assertEqual(ctx.exception.code, 2)


if __name__ == '__main__':
    unittest.main()
