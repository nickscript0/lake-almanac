import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getSensorArchiveFolder, getSensorConfig, resolveSensorConfigs, supportsSensorDay } from '../sensor-config';

describe('sensor config', () => {
    it('should resolve all sensors by default', () => {
        assert.deepEqual(
            resolveSensorConfigs().map((sensor) => sensor.key),
            ['outdoor-air', 'lake-water']
        );
    });

    it('should resolve the lake-water sensor explicitly', () => {
        const sensor = resolveSensorConfigs('lake-water')[0];

        assert.equal(sensor.key, 'lake-water');
        assert.equal(sensor.outputPath, 'output/lake-water-almanac.json');
        assert.deepEqual(
            sensor.metrics.map((metric) => metric.key),
            ['deepWater', 'lakeAir', 'surfaceWater']
        );
    });

    it('should calculate the lake-water archive path under its own namespace', () => {
        const sensor = getSensorConfig('lake-water');
        assert.equal(getSensorArchiveFolder(sensor, '2026-05-09'), 'output/responses-archive/lake-water/2026');
    });

    it('should skip dates before the lake-water sensor start date', () => {
        const sensor = getSensorConfig('lake-water');

        assert.equal(supportsSensorDay(sensor, '2026-05-02'), false);
        assert.equal(supportsSensorDay(sensor, '2026-05-03'), true);
    });
});
