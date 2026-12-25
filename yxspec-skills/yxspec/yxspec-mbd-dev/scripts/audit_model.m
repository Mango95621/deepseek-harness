function r = audit_model(modelFile, baselineFile, opts)
%AUDIT_MODEL 交付闸门总入口: 一次性跑完整 audit 集并输出单页报告。
%  r = audit_model(modelFile, baselineFile, opts)
%  modelFile 被审文件(.slx); baselineFile 语义基准(可省略/空=免语义对比);
%  opts.pattern(缺省 '') / opts.subSys(缺省 '') / 各阈值同成员脚本。
%  输出 r: 八个成员 pass 汇总 + r.pass(全部通过) + r.report(单页文本)。
%  2026-09-14 增补两成员（此前闸门对这两类违规不设防，实测 pwr_mgr 曾带 29 条
%  穿块/穿标签 + 9 条端口卡远离连接块判 OVERALL true）：
%    audit_cross 线穿块/线穿标签（零豁免，有向交叠）；audit_near R-01 端口卡就近。
%  用途: 交付闸门引用(代理自查后主对话复核), 任一项 fail 即不可交付。
%  非硬编码: 一切路径/阈值参数化; 无状态; 不修改模型。audit 集。
arguments
    modelFile {mustBeFile}
    baselineFile = ''
    opts = struct()
end
if isempty(baselineFile), baselineFile = ''; else, baselineFile = string(baselineFile); end

r = struct();
r.structure = audit_structure(modelFile, opts);
r.lines = audit_lines(modelFile, opts);
r.cross = audit_cross(modelFile, opts);
r.near = audit_near(modelFile, opts);
if ~isempty(baselineFile)
    r.semantic = audit_semantic(char(baselineFile), modelFile, opts);
end
r.r08 = audit_r08(modelFile, opts);
r.orientation = audit_orientation(modelFile, opts);
if isfield(opts, 'subSys') && ~isempty(opts.subSys)
    r.ports = audit_ports(modelFile, opts);
end

names = fieldnames(r);
isPass = zeros(numel(names), 1);
for i = 1:numel(names)
    isPass(i) = r.(names{i}).pass;
end
r.pass = all(isPass);

% --- 单页报告 ---
L = {};
L{end+1} = sprintf('=== AUDIT REPORT: %s ===', modelFile);
L{end+1} = sprintf('structure : pass=%d  (charts=%d)', r.structure.pass, numel(r.structure.charts));
for i = 1:numel(r.structure.charts)
    e = r.structure.charts(i);
    L{end+1} = sprintf('   %-14s st=%d tr=%d jn=%d maxFan=%d badsrc=%d orph=%d', ...
        e.name, e.states, e.transitions, e.junctions, e.maxfanout, e.badsrcCnt, e.orphanCnt);
end
L{end+1} = sprintf('lines     : pass=%d (total=%d slanted=%d microstep=%d L3=%d)', ...
    r.lines.pass, r.lines.total, r.lines.slanted, r.lines.microstep, r.lines.pts4p);
L{end+1} = sprintf('cross     : pass=%d (block=%d label=%d)', ...
    r.cross.pass, r.cross.crossBlock, r.cross.crossLabel);
L{end+1} = sprintf('near      : pass=%d (cards=%d viol=%d)', ...
    r.near.pass, r.near.total, r.near.violations);
if isfield(r, 'semantic')
    patt = ''; if isfield(opts, 'pattern'), patt = opts.pattern; end
    L{end+1} = sprintf('semantic  : pass=%d (vs %s, pattern="%s")', ...
        r.semantic.pass, baselineFile, patt);
end
L{end+1} = sprintf('r08       : pass=%d (hosts=%d)', r.r08.pass, numel(r.r08.hosts));
L{end+1} = sprintf('orient    : pass=%d (charts=%d)', r.orientation.pass, numel(r.orientation.charts));
if isfield(r, 'ports')
    L{end+1} = sprintf('ports     : pass=%d (pitchMin=%g uniform=%d cardOv=%d)', ...
        r.ports.pass, r.ports.pitchMin, r.ports.pitchUniform, r.ports.cardOverlap);
end
L{end+1} = sprintf('=== OVERALL: %s ===', char(string(r.pass)));
r.report = strjoin(L, newline);
fprintf('%s\n', r.report);
end
