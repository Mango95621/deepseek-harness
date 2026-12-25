function r = audit_lines(modelFile, opts)
%AUDIT_LINES 画布线条几何审计: 斜段 / 微台阶错位掩盖 / L0-L2-L3 存点分布。
%  r = audit_lines(modelFile, opts)
%  opts.sysPath 目标画布(缺省=bdroot); opts.STEP_MAX 微台阶 |dy| 上限(缺省 20);
%     opts.END_TOL 两端端口行差容忍(缺省 3)
%  输出: r.total / r.slanted / r.microstep / r.pts2 / r.pts3 / r.pts4p /
%        r.pass = (slanted==0 && microstep==0 && pts4p==0)
%  判据: 斜段=任一相邻段 dx!=0&&dy!=0; 微台阶=折点>2 且存在 0<|dy|<=STEP_MAX 的
%    中间垂直段且两端行差<=END_TOL; pts4p = L3 形态(≥2 折点)计数。
%  非硬编码: 路径/阈值参数化; 无状态。audit 集。
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'STEP_MAX'), opts.STEP_MAX = 20; end
if ~isfield(opts, 'END_TOL'), opts.END_TOL = 3; end
prep_load(modelFile);
if isfield(opts, 'sysPath'), target = opts.sysPath; else, target = bdroot; end
lhs = find_system(target, 'FindAll', 'on', 'SearchDepth', 1, 'Type', 'line');
r = struct('total', 0, 'slanted', 0, 'microstep', 0, 'pts2', 0, 'pts3', 0, 'pts4p', 0, 'pass', 0);
for k = 1:numel(lhs)
    p = get_param(lhs(k), 'Points');
    if isempty(p), continue; end
    r.total = r.total + 1;
    n = size(p, 1);
    sln = 0; micro = 0;
    for q = 2:n
        dx = p(q,1) - p(q-1,1); dy = p(q,2) - p(q-1,2);
        if dx ~= 0 && dy ~= 0, sln = sln + 1; end
    end
    for q = 2:n
        dx = p(q,1) - p(q-1,1); dy = p(q,2) - p(q-1,2);
        if dx == 0 && dy ~= 0 && abs(dy) <= opts.STEP_MAX && n > 2
            rowDiff = abs(p(1,2) - p(end,2));
            if rowDiff <= opts.END_TOL, micro = micro + 1; end
        end
    end
    if sln > 0, r.slanted = r.slanted + 1; end
    if micro > 0, r.microstep = r.microstep + 1; end
    if n == 2, r.pts2 = r.pts2 + 1; elseif n == 3, r.pts3 = r.pts3 + 1; else, r.pts4p = r.pts4p + 1; end
end
r.pass = (r.slanted == 0 && r.microstep == 0 && r.pts4p == 0);
bdclose all;
end
