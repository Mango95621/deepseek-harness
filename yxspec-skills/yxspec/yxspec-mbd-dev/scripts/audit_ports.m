function r = audit_ports(modelFile, opts)
%AUDIT_PORTS 端口卡列审计: 同级 pitch 一致性 / 卡-卡重叠 / 模块-卡重叠 / 线穿块。
%  r = audit_ports(modelFile, opts)
%  opts.sysPath 目标画布(缺省=bdroot); opts.PITCH_MIN(缺省 15, 卡高16+2? 用=minPitch);
%     opts.PITCH_TOL 同级一致性容差(缺省 2); opts.CARD_H(缺省 16, 端口卡高)
%  输出: r.cardList / r.pitchMin / r.pitchUniform / r.cardOverlap / r.modCardOverlap /
%        r.lineInModule / r.pass
%  判据: 同列卡(同 x 左缘)相邻 pitch 须一致(±PITCH_TOL) 且 >= 卡高+PITCH_MIN-16?
%     —— 简化: pitch >= PITCH_MIN 且 (max-min)<=PITCH_TOL; 卡矩形成对相交=重叠;
%     模块(非 Inport/Outport/父)与卡矩形相交=重叠; 线 Points 点落模块矩形(排除源/目标)=穿块。
%  非硬编码: 路径/阈值参数化; 无状态。audit 集。
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'PITCH_MIN'), opts.PITCH_MIN = 15; end
if ~isfield(opts, 'PITCH_TOL'), opts.PITCH_TOL = 2; end
prep_load(modelFile);
if isfield(opts, 'sysPath'), target = opts.sysPath; else, target = bdroot; end
blks = find_system(target, 'SearchDepth', 1, 'Type', 'Block');
names = cell(numel(blks), 1); poss = zeros(numel(blks), 4); bt = cell(numel(blks), 1);
for k = 1:numel(blks)
    names{k} = get_param(blks{k}, 'Name');
    bt{k} = get_param(blks{k}, 'BlockType');
    p_k = get_param(blks{k}, 'Position');                    % 修复（pwr_setup 实测）：
    if iscell(p_k), p_k = cell2mat(p_k); end                  % 搜索目标含特殊对象时 Position 可为 cell/变长
    if numel(p_k) >= 4, poss(k,:) = p_k(1:4); end
end
isPort = false(numel(bt), 1);
isMod  = false(numel(bt), 1);
for k = 1:numel(bt)
    isPort(k) = strcmp(bt{k}, 'Inport') || strcmp(bt{k}, 'Outport');
    isMod(k) = ~isPort(k) && ~strcmp(names{k}, get_param(target, 'Name'));
end
% --- 同列卡 pitch ---
pitches = [];
for col = {'Inport', 'Outport'}
    sel = find(strcmp(bt, col{1}) & isPort);
    if numel(sel) < 2, continue; end
    xs = poss(sel, 1); ys = poss(sel, 2);
    uniqX = unique(xs);
    for ux = uniqX.'
        s2 = sel(xs == ux);
        yls = sort(poss(s2, 2));
        d = diff(yls);
        if ~isempty(d), pitches = [pitches; d]; end
    end
end
r.pitchMin = min([pitches, inf]);
r.pitchUniform = isempty(pitches) || (max(pitches) - min(pitches)) <= opts.PITCH_TOL;
% --- 卡-卡重叠 ---
r.cardOverlap = 0;
for i = 1:numel(blks), for j = i+1:numel(blks)
    if ~isPort(i) || ~isPort(j), continue; end
    a = poss(i,:); b = poss(j,:);
    if a(1) < b(3) && b(1) < a(3) && a(2) < b(4) && b(2) < a(4), r.cardOverlap = r.cardOverlap + 1; end
end, end
% --- 模块-卡重叠 ---
r.modCardOverlap = 0;
modIdx = find(isMod);
for i = modIdx.'
    a = poss(i,:);
    for j = 1:numel(blks)
        if ~isPort(j), continue; end
        b = poss(j,:);
        if a(1) < b(3) && b(1) < a(3) && a(2) < b(4) && b(2) < a(4), r.modCardOverlap = r.modCardOverlap + 1; end
    end
end
% --- 线穿模块 ---
r.lineInModule = 0;
lhs = find_system(target, 'FindAll', 'on', 'SearchDepth', 1, 'Type', 'line');
for k = 1:numel(lhs)
    p = get_param(lhs(k), 'Points');
    if isempty(p), continue; end
    src = get_param(lhs(k), 'SrcBlockHandle'); dst = get_param(lhs(k), 'DstBlockHandle');
    for q = 1:size(p, 1)
        for h = modIdx.'
            if any(h == src) || any(h == dst), continue; end
            a = poss(h,:);
            if p(q,1) > a(1) && p(q,1) < a(3) && p(q,2) > a(2) && p(q,2) < a(4)
                r.lineInModule = r.lineInModule + 1;
                break;
            end
        end
    end
end
r.pass = r.pitchUniform && r.pitchMin >= opts.PITCH_MIN && r.cardOverlap == 0 && ...
    r.modCardOverlap == 0 && r.lineInModule == 0;
bdclose all;
end
