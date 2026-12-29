use cadmpeg_ir::CadIr;
use cadmpeg_tessellate::Options;

// cadmpeg 0.7.10 的边界、面内细分均允许超过给定限值 0.1% 才分裂。
// FaceMesh.deviation 只检查修剪边，不能用它代替面内弦高检查。
pub(crate) fn sampling(ir: &CadIr, limits: Options) -> Options {
    const SPLIT_FACTOR: f64 = 1.001;
    // 按零件坐标最大的分量估计 f32 舍入的半个间距。拓扑点未必覆盖
    // 曲面极值，至少留 0.2% 余量。极远坐标下仍给细分保留一半预算。
    let extent = ir.geometry.points.iter().fold(0.0_f32, |max, point| {
        let p = point.position().get();
        max.max(p.x.abs().max(p.y.abs()).max(p.z.abs()) as f32)
    });
    let rounding = f64::from(extent.next_up() - extent) * 0.5;
    let reserve = rounding.clamp(limits.chord * 0.002, limits.chord * 0.5);
    Options {
        chord: (limits.chord - reserve) / SPLIT_FACTOR,
        angle: limits.angle / SPLIT_FACTOR,
        ..limits
    }
}
