function r = audit_near(modelFile, opts)
%AUDIT_NEAR R-01 端口卡就近审计（SKILL-LAY-001 §2-1）:
%  端口卡到其【直接连接块】的曼哈顿净距（水平间隙 + 垂直间隙）须 <= PORT_NEAR_MAX。
%  r = audit_near(modelFile, opts)
%  opts.PORT_NEAR_MAX 净距上限(缺省 240px); opts.subSys 限定画布(缺省=全部画布)
%  输出: r.total / r.violations / r.list(k).canvas/card/peer/px; r.pass = (violations==0)
%  取边：PortConnectivity（Inport 看 DstBlock / Outport 看 SrcBlock）——不靠几何邻近猜测；
%  多目标扇出取【最近】连接块；端口卡↔端口卡不计为连接块（其间距由 R-08②-a 管制）；
%  端口卡无任何直接连接块（悬空）时本项不适用。
%  与 verify_layout.m 的 ==3e 桶同口径（阈值默认值必须一致）。
%  非硬编码: 路径/阈值参数化; 无状态; 不修改模型。audit 集。
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'PORT_NEAR_MAX'), opts.PORT_NEAR_MAX = 240; end
prep_load(modelFile);

subs = find_system(bdroot, 'LookUnderMasks', 'all', 'FollowLinks', 'on', ...
                   'IncludeCommented', 'on', 'BlockType', 'SubSystem');
canvases = [{bdroot}, subs'];
if isfield(opts, 'subSys') && ~isempty(opts.subSys)
    canvases = {opts.subSys};
end

tpl = struct('canvas', {}, 'card', {}, 'peer', {}, 'px', {});
r = struct('total', 0, 'violations', 0, 'list', tpl, 'pass', 0);

for ci = 1:numel(canvases)
    c = canvases{ci};
    blks = find_system(c, 'SearchDepth', 1, 'LookUnderMasks', 'all', ...
                       'IncludeCommented', 'on', 'Type', 'block');
    blks = blks(~strcmp(blks, c));
    posmap = containers.Map();
    for b = blks'
        try
            posmap(b{1}) = get_param(b{1}, 'Position');
        catch
        end
    end
    if isempty(posmap), continue; end

    for b = blks'
        try
            tb = char(get_param(b{1}, 'BlockType'));
        catch
            continue;
        end
        if ~(strcmp(tb, 'Inport') || strcmp(tb, 'Outport')), continue; end
        try
            pcv = get_param(b{1}, 'PortConnectivity');
        catch
            continue;
        end
        r.total = r.total + 1;
        peerH = [];
        for k = 1:numel(pcv)
            if ~isempty(pcv(k).SrcBlock), peerH = [peerH; pcv(k).SrcBlock(:)]; end %#ok<AGROW>
            if ~isempty(pcv(k).DstBlock), peerH = [peerH; pcv(k).DstBlock(:)]; end %#ok<AGROW>
        end
        p1 = posmap(b{1});
        bestGap = inf; bestPeer = '';
        for q = 1:numel(peerH)
            pk = getfullname(peerH(q));
            if ~isKey(posmap, pk), continue; end
            try
                pt = char(get_param(peerH(q), 'BlockType'));
            catch
                continue;
            end
            if strcmp(pt, 'Inport') || strcmp(pt, 'Outport'), continue; end
            p2 = posmap(pk);
            gx = max([p2(1) - p1(3), p1(1) - p2(3), 0]);
            gy = max([p2(2) - p1(4), p1(2) - p2(4), 0]);
            if gx + gy < bestGap
                bestGap = gx + gy; bestPeer = pk;
            end
        end
        if isfinite(bestGap) && bestGap > opts.PORT_NEAR_MAX
            r.list(end+1) = struct('canvas', c, 'card', b{1}, 'peer', bestPeer, 'px', bestGap); %#ok<AGROW>
            r.violations = r.violations + 1;
        end
    end
end
r.pass = (r.violations == 0);
end
