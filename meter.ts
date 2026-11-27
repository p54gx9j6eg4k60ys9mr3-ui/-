enum WindDigitOrder {
    //% block="左端がDS1"
    DS1Left,
    //% block="左端がDS4"
    DS4Left
}

enum WindMeasureMode {
    None,
    Current,
    Voltage,
    Power,
    AveragePower,
    MaxPower,
    TotalEnergy
}

//% color=#276F68 icon="\uf0e7" block="風車電力計"
namespace windMeter {
    const address = 0x48
    // AIN0/GND, ±2.048V (1LSB = 0.0625mV), single-shot, 128 SPS
    const config = 0xC583
    // 0〜9の7セグメント点灯パターン
    const digits = [63, 6, 91, 79, 102, 109, 125, 7, 127, 111]

    let order = WindDigitOrder.DS1Left
    let currentMode = WindMeasureMode.None
    let loopStarted = false
    let initialized = false

    // 7セグメントLEDドライバの初期化
    function initDisplay() {
        if (initialized) return
        initialized = true
        pins.digitalWritePin(DigitalPin.P8, 1)
        pins.digitalWritePin(DigitalPin.P13, 0)
        pins.digitalWritePin(DigitalPin.P16, 0)
        display([0, 0, 0, 0])
        pins.digitalWritePin(DigitalPin.P8, 0)
    }

    // 4桁7セグメントディスプレイへの送信
    function display(glyphs: number[]) {
        for (let stage = 3; stage >= 0; stage--) {
            let index = order == WindDigitOrder.DS1Left ? stage : 3 - stage
            let value = 255 ^ glyphs[index]
            for (let bit = 7; bit >= 0; bit--) {
                pins.digitalWritePin(DigitalPin.P15, (value >> bit) & 1)
                pins.digitalWritePin(DigitalPin.P13, 1)
                pins.digitalWritePin(DigitalPin.P13, 0)
            }
        }
        pins.digitalWritePin(DigitalPin.P16, 1)
        pins.digitalWritePin(DigitalPin.P16, 0)
    }

    // ADS1115から生のADC値を読み取る
    function readAdcRaw(): number {
        let request = pins.createBuffer(3)
        request[0] = 1
        request[1] = config >> 8
        request[2] = config & 255
        pins.i2cWriteBuffer(address, request)
        basic.pause(15)
        pins.i2cWriteNumber(address, 1, NumberFormat.UInt8BE, true)
        if (pins.i2cReadNumber(address, NumberFormat.UInt16BE) != config) {
            return -999 // 通信エラー
        }
        pins.i2cWriteNumber(address, 0, NumberFormat.UInt8BE, true)
        return pins.i2cReadNumber(address, NumberFormat.Int16BE)
    }

    // 生のADC値から電圧(mV)を計算（±2.048Vレンジ = 0.0625mV/bit）
    function rawToVoltageMv(raw: number): number {
        return Math.max(0, raw) * 0.0625
    }

    // 数値を4桁7セグ（小数第1位付き: XXX.X）で表示する共通処理
    // 999.9を超える場合は自動的に整数表示（1000〜9999）へ切り替える
    function displaySmartNumber(value: number) {
        let safeVal = Math.max(0, value)
        if (safeVal < 1000) {
            let tenths = Math.round(safeVal * 10)
            let d0 = Math.idiv(tenths, 1000) % 10
            let d1 = Math.idiv(tenths, 100) % 10
            let d2 = Math.idiv(tenths, 10) % 10
            let d3 = tenths % 10

            display([
                d0 ? digits[d0] : 0,
                (d0 || d1) ? digits[d1] : 0,
                digits[d2] | 128, // 小数点
                digits[d3]
            ])
        } else {
            let intVal = Math.min(9999, Math.round(safeVal))
            let d0 = Math.idiv(intVal, 1000) % 10
            let d1 = Math.idiv(intVal, 100) % 10
            let d2 = Math.idiv(intVal, 10) % 10
            let d3 = intVal % 10

            display([
                d0 ? digits[d0] : 0,
                (d0 || d1) ? digits[d1] : 0,
                (d0 || d1 || d2) ? digits[d2] : 0,
                digits[d3]
            ])
        }
    }

    // --- 1. 電流（mA）表示（例: 12.5 mA） ---
    function showCurrentOnce() {
        let raw = readAdcRaw()
        if (raw == -999) { display([0, 121, 80, 80]); return } // Err
        if (raw >= 32760) { display([0, 0, 118, 6]); return }  // HI

        let voltageMv = rawToVoltageMv(raw)
        let currentMa = voltageMv / 100
        displaySmartNumber(currentMa)
    }

    // --- 2. 電圧（V）表示（例: 1.25 V） ---
    function showVoltageOnce() {
        let raw = readAdcRaw()
        if (raw == -999) { display([0, 121, 80, 80]); return } // Err
        if (raw >= 32760) { display([0, 0, 118, 6]); return }  // HI

        let voltageMv = rawToVoltageMv(raw)
        let vHundredths = Math.min(999, Math.round(voltageMv / 10))
        let d1 = Math.idiv(vHundredths, 100) % 10
        let d2 = Math.idiv(vHundredths, 10) % 10
        let d3 = vHundredths % 10

        display([
            0,
            digits[d1] | 128, // 1の位に小数点
            digits[d2],
            digits[d3]
        ])
    }

    // --- 3. 瞬時電力（mW）表示（例: 15.6 mW） ---
    function showPowerOnce() {
        let raw = readAdcRaw()
        if (raw == -999) { display([0, 121, 80, 80]); return } // Err
        if (raw >= 32760) { display([0, 0, 118, 6]); return }  // HI

        let voltageMv = rawToVoltageMv(raw)
        let powerMw = (voltageMv * voltageMv) / 100000
        displaySmartNumber(powerMw)
    }

    // バックグラウンド定期更新ループ
    function ensureBackgroundLoop() {
        if (loopStarted) return
        loopStarted = true
        control.inBackground(function () {
            while (true) {
                let startTime = input.runningTime()
                if (currentMode == WindMeasureMode.Current) {
                    showCurrentOnce()
                } else if (currentMode == WindMeasureMode.Voltage) {
                    showVoltageOnce()
                } else if (currentMode == WindMeasureMode.Power) {
                    showPowerOnce()
                }
                basic.pause(Math.max(50, 1000 - (input.runningTime() - startTime)))
            }
        })
    }

    /** 100Ωの負荷電流（mA）を1秒ごとに表示する。 */
    //% blockId=wind_meter_start_current block="100Ωの電流(mA)を表示する %direction"
    //% weight=100
    export function start(direction: WindDigitOrder) {
        order = direction
        initDisplay()
        currentMode = WindMeasureMode.Current
        showCurrentOnce()
        ensureBackgroundLoop()
    }

    /** 100Ωの負荷電圧（V）を1秒ごとに表示する。 */
    //% blockId=wind_meter_start_voltage block="100Ωの電圧(V)を表示する %direction"
    //% weight=90
    export function startVoltage(direction: WindDigitOrder) {
        order = direction
        initDisplay()
        currentMode = WindMeasureMode.Voltage
        showVoltageOnce()
        ensureBackgroundLoop()
    }

    /** 100Ωの負荷電力（mW）を1秒ごとに表示する。 */
    //% blockId=wind_meter_start_power block="100Ωの電力(mW)を表示する %direction"
    //% weight=80
    export function startPower(direction: WindDigitOrder) {
        order = direction
        initDisplay()
        currentMode = WindMeasureMode.Power
        showPowerOnce()
        ensureBackgroundLoop()
    }

    /** 100Ωの負荷における指定秒数間の平均電力（mW）を計測して表示する。 */
    //% blockId=wind_meter_average_power
    //% block="100Ωの平均電力(mW)を %seconds 秒間計測して表示する %direction"
    //% seconds.defl=10
    //% seconds.min=1 seconds.max=300
    //% weight=70
    export function measureAveragePower(seconds: number, direction: WindDigitOrder) {
        order = direction
        initDisplay()
        currentMode = WindMeasureMode.AveragePower
        display([64, 64, 64, 64]) // 計測中は「----」を表示

        control.inBackground(function () {
            let sumPowerMw = 0
            let sampleCount = 0
            let startTime = input.runningTime()
            let durationMs = Math.max(1, seconds) * 1000

            while (input.runningTime() - startTime < durationMs) {
                if (currentMode != WindMeasureMode.AveragePower) return

                let raw = readAdcRaw()
                if (raw == -999) {
                    display([0, 121, 80, 80]) // Err
                    return
                }
                if (raw >= 32760) {
                    display([0, 0, 118, 6]) // HI
                    return
                }

                let voltageMv = rawToVoltageMv(raw)
                let powerMw = (voltageMv * voltageMv) / 100000
                sumPowerMw += powerMw
                sampleCount++

                basic.pause(100)
            }

            if (currentMode != WindMeasureMode.AveragePower) return

            let avgPowerMw = sampleCount > 0 ? (sumPowerMw / sampleCount) : 0
            displaySmartNumber(avgPowerMw)
        })
    }

    /** 100Ωの負荷における指定秒数間の最大電力（mW）を計測して表示する。 */
    //% blockId=wind_meter_max_power
    //% block="100Ωの最大電力(mW)を %seconds 秒間計測して表示する %direction"
    //% seconds.defl=10
    //% seconds.min=1 seconds.max=300
    //% weight=60
    export function measureMaxPower(seconds: number, direction: WindDigitOrder) {
        order = direction
        initDisplay()
        currentMode = WindMeasureMode.MaxPower
        display([64, 64, 64, 64]) // 計測中は「----」を表示

        control.inBackground(function () {
            let maxPowerMw = 0
            let startTime = input.runningTime()
            let durationMs = Math.max(1, seconds) * 1000

            while (input.runningTime() - startTime < durationMs) {
                if (currentMode != WindMeasureMode.MaxPower) return

                let raw = readAdcRaw()
                if (raw == -999) {
                    display([0, 121, 80, 80]) // Err
                    return
                }
                if (raw >= 32760) {
                    display([0, 0, 118, 6]) // HI
                    return
                }

                let voltageMv = rawToVoltageMv(raw)
                let powerMw = (voltageMv * voltageMv) / 100000
                if (powerMw > maxPowerMw) {
                    maxPowerMw = powerMw
                }

                basic.pause(100)
            }

            if (currentMode != WindMeasureMode.MaxPower) return

            displaySmartNumber(maxPowerMw)
        })
    }

    /** 100Ωの負荷における指定秒数間の積算電力（電力量: mJ = mW・s）を計測して表示する。 */
    //% blockId=wind_meter_total_energy
    //% block="100Ωの積算電力(mJ)を %seconds 秒間計測して表示する %direction"
    //% seconds.defl=10
    //% seconds.min=1 seconds.max=300
    //% weight=50
    export function measureTotalEnergy(seconds: number, direction: WindDigitOrder) {
        order = direction
        initDisplay()
        currentMode = WindMeasureMode.TotalEnergy
        display([64, 64, 64, 64]) // 計測中は「----」を表示

        control.inBackground(function () {
            let totalEnergyMj = 0
            let startTime = input.runningTime()
            let lastSampleTime = startTime
            let durationMs = Math.max(1, seconds) * 1000

            while (input.runningTime() - startTime < durationMs) {
                if (currentMode != WindMeasureMode.TotalEnergy) return

                let raw = readAdcRaw()
                if (raw == -999) {
                    display([0, 121, 80, 80]) // Err
                    return
                }
                if (raw >= 32760) {
                    display([0, 0, 118, 6]) // HI
                    return
                }

                let now = input.runningTime()
                let dtSeconds = (now - lastSampleTime) / 1000
                lastSampleTime = now

                let voltageMv = rawToVoltageMv(raw)
                let powerMw = (voltageMv * voltageMv) / 100000
                totalEnergyMj += powerMw * dtSeconds

                basic.pause(100)
            }

            if (currentMode != WindMeasureMode.TotalEnergy) return

            displaySmartNumber(totalEnergyMj)
        })
    }
}
