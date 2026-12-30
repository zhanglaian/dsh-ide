// 夹具：故意保留一个类型错误（tsc --noEmit 应报 TS2322）。
export const broken: number = 'not a number'
