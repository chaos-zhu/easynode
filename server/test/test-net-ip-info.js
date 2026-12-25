import assert from 'node:assert/strict'
import axios from 'axios'

// 模拟各 IP 归属地接口的响应, 不发起真实网络请求
let mode = 'ip2locationOnly'
const calls = []

const ip2locationIoData = {
  ip: '8.8.8.8',
  country_code: 'US',
  country_name: 'United States of America',
  region_name: 'California',
  city_name: 'Mountain View',
  asn: '15169',
  as: 'Google LLC',
  is_proxy: false
}

axios.defaults.adapter = async (config) => {
  const url = config.url
  calls.push({ url, authorization: config.headers?.get ? config.headers.get('Authorization') : config.headers?.Authorization })
  const ok = (data) => ({ data, status: 200, statusText: 'OK', headers: {}, config })
  const fail = () => Promise.reject(Object.assign(new Error('simulated failure'), { config }))
  if (url.startsWith('https://api.ip2location.io/')) {
    if (mode === 'allFail') return fail()
    return ok(mode === 'nullCountry' ? { ...ip2locationIoData, country_name: null, region_name: null, city_name: null } : ip2locationIoData)
  }
  if (mode === 'firstOk' && url.startsWith('http://ip-api.com/')) {
    return ok({ query: '8.8.8.8', country: '美国', regionName: '弗吉尼亚', city: '阿什本' })
  }
  return fail()
}

const { getNetIPInfo } = await import('../app/utils/tools.js')
const ip2locationCalls = () => calls.filter(item => item.url.startsWith('https://api.ip2location.io/'))

// 1. 其它接口全部失败时, 使用 IP2Location.io 的结果
delete process.env.IP2LOCATION_IO_KEY
mode = 'ip2locationOnly'
calls.length = 0
let info = await getNetIPInfo('8.8.8.8')
assert.equal(info.ip, '8.8.8.8')
assert.equal(info.country, 'United States of America')
assert.equal(info.city, 'California Mountain View')
assert.equal(ip2locationCalls().length, 1)
assert.equal(ip2locationCalls()[0].url, 'https://api.ip2location.io/?ip=8.8.8.8&format=json')
assert.equal(ip2locationCalls()[0].authorization, undefined)

// 2. 前面的接口有结果时, 仍然优先使用前面的结果
mode = 'firstOk'
info = await getNetIPInfo('8.8.8.8')
assert.equal(info.country, '美国')
assert.equal(info.city, '弗吉尼亚 阿什本')

// 3. 配置 IP2LOCATION_IO_KEY 时通过请求头发送密钥, 不放在 URL 中
process.env.IP2LOCATION_IO_KEY = 'test-key'
mode = 'ip2locationOnly'
calls.length = 0
info = await getNetIPInfo('2001:4860:4860::8888')
assert.equal(ip2locationCalls()[0].authorization, 'Bearer test-key')
assert.equal(ip2locationCalls()[0].url.includes('test-key'), false)
assert.equal(ip2locationCalls()[0].url, 'https://api.ip2location.io/?ip=2001%3A4860%3A4860%3A%3A8888&format=json')
delete process.env.IP2LOCATION_IO_KEY

// 4. 未传入 IP 时省略 ip 参数, 查询本机公网 IP
calls.length = 0
await getNetIPInfo()
assert.equal(ip2locationCalls()[0].url, 'https://api.ip2location.io/?format=json')

// 5. IP2Location.io 返回空国家(如保留地址)时不作为有效结果
mode = 'nullCountry'
info = await getNetIPInfo('8.8.8.8')
assert.equal(info.country, '未知')

// 6. 所有接口失败时返回未知
mode = 'allFail'
info = await getNetIPInfo('8.8.8.8')
assert.equal(info.country, '未知')

// 7. 局域网 IP 不请求外部接口
calls.length = 0
info = await getNetIPInfo('192.168.1.10')
assert.equal(info.country, '本地')
assert.equal(calls.length, 0)

console.log('net ip info fallback tests passed')
