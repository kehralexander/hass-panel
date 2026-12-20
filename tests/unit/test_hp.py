"""Tests for skill/hp.py pure helpers (no gsettings access)."""
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('hp', pathlib.Path(__file__).parents[2] / 'skill' / 'hp.py')
hp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hp)


def bar(**kw):
    return dict(hp.DEFAULTS['bar'], id='b', type='bar', **kw)


class CoerceTest(unittest.TestCase):
    def test_aliases_and_types(self):
        it = bar()
        hp.apply_kv(it, ['e=sensor.x', 'rem=sensor.r', 'hideZero=yes', 'max=250', 'text=both', 'hide=off,idle'])
        self.assertEqual(it['entity'], 'sensor.x')
        self.assertEqual(it['remainingEntity'], 'sensor.r')
        self.assertIs(it['hideZero'], True)
        self.assertEqual(it['max'], 250)
        self.assertEqual(it['panelText'], 'both')
        self.assertEqual(it['hideStates'], 'off,idle')

    def test_list_ops(self):
        it = bar(details=['a'])
        hp.apply_kv(it, ['details+=b,a'])
        self.assertEqual(it['details'], ['a', 'b'])
        hp.apply_kv(it, ['details-=a'])
        self.assertEqual(it['details'], ['b'])
        hp.apply_kv(it, ['details='])
        self.assertEqual(it['details'], [])

    def test_rejects_bad_input(self):
        for bad in (['colour=x'], ['click=bogus'], ['hideZero=maybe'], ['max=lots'], ['entity+=x'], ['novalue']):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                hp.apply_kv(bar(), bad)

    def test_toggle_fields(self):
        it = dict(hp.DEFAULTS['toggle'], id='t', type='toggle')
        hp.apply_kv(it, ['es=light.a,light.b'])
        self.assertEqual(it['entities'], ['light.a', 'light.b'])
        with self.assertRaises(SystemExit):
            hp.apply_kv(it, ['entity=sensor.x'])

    def test_line_is_compact(self):
        line = hp.line(0, bar(label='Dryer', entity='sensor.d', hideZero=True))
        self.assertIn('0 b bar "Dryer"', line)
        self.assertIn('hideZero=True', line)
        self.assertNotIn('colorMode', line)

    def test_climate_and_room(self):
        it = dict(hp.DEFAULTS['climate'], id='c', type='climate')
        hp.apply_kv(it, ['e=climate.x', 'text=both', 'room=Büro'])
        self.assertEqual((it['entity'], it['panelText'], it['room']), ('climate.x', 'both', 'Büro'))
        with self.assertRaises(SystemExit):
            hp.apply_kv(it, ['text=percent'])  # a bar value, not a climate one
        self.assertIn('0 c climate @Büro', hp.line(0, it))

    def test_bar_style(self):
        it = bar()
        hp.apply_kv(it, ['style=circle'])
        self.assertEqual(it['barStyle'], 'circle')
        self.assertIn('barStyle=circle', hp.line(0, it))
        with self.assertRaises(SystemExit):
            hp.apply_kv(bar(), ['style=round'])

    def test_line_ignores_fields_of_other_types(self):
        tog = dict(hp.DEFAULTS['toggle'], id='t', type='toggle', max=100)
        self.assertNotIn('max', hp.line(0, tog))


if __name__ == '__main__':
    unittest.main()
