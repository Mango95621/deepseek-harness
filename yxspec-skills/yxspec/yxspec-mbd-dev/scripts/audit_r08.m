function r = audit_r08(modelFile, opts)
%AUDIT_R08 R-08 端口名称标签避让审计(通用判据):
%  ① 同行入/出端口名标签带 (lw_in+lw_out+4) <= 块宽;
%  ② 同侧相邻端口行距 >= PITCH_MIN(15px)。
%  r = audit_r08(modelFile, opts)
%  适用: 任意 Stateflow 图表宿主块(Stateflow.Chart.Path 即为块路径)。
%  opts.W_CH 单字符标签宽(缺省 7px @10pt); opts.MARGIN(缺省 4); opts.PITCH_MIN(缺省 15)
%  输出: r.hosts(i).name/W/band/maxIn/maxOut/pitchIn/pitchOut/ok; r.pass = 全部 ok
%  非硬编码: 阈值参数化; 端口名取 Stateflow.Data·Scope/Port 序, 不绑定模型名。
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'W_CH'), opts.W_CH = 7; end
if ~isfield(opts, 'MARGIN'), opts.MARGIN = 4; end
if ~isfield(opts, 'PITCH_MIN'), opts.PITCH_MIN = 15; end
prep_load(modelFile);
rt = sfroot;
charts = rt.find('-isa', 'Stateflow.Chart');
tpl = struct('name', {}, 'path', {}, 'W', {}, 'band', {}, 'maxIn', {}, 'maxOut', {}, ...
    'pitchIn', {}, 'pitchOut', {}, 'ok', {});
r = struct('hosts', tpl, 'pass', 0);
for ci = 1:numel(charts)
    ch = charts(ci);
    pos = get_param(ch.Path, 'Position'); W = pos(3) - pos(1);
    ph = get_param(ch.Path, 'PortHandles');
    ds = ch.find('-isa', 'Stateflow.Data');
    maxIn = 0; maxOut = 0; iny = zeros(0,1); outy = zeros(0,1);
    for k = 1:numel(ds)
        d = ds(k);
        if strcmp(d.Scope, 'Input') && d.Port > 0 && d.Port <= numel(ph.Inport)
            maxIn = max(maxIn, numel(d.Name));
            pp = get_param(ph.Inport(d.Port), 'Position'); iny(end+1) = pp(2);
        elseif strcmp(d.Scope, 'Output') && d.Port > 0 && d.Port <= numel(ph.Outport)
            maxOut = max(maxOut, numel(d.Name));
            pp = get_param(ph.Outport(d.Port), 'Position'); outy(end+1) = pp(2);
        end
    end
    band = (maxIn + maxOut) * opts.W_CH + opts.MARGIN;
    ok = band <= W;
    if ~isempty(iny), pitchIn = min(diff(sort(iny))); else, pitchIn = inf; end
    if ~isempty(outy), pitchOut = min(diff(sort(outy))); else, pitchOut = inf; end
    % 修复（pwr_setup 实测）：单端口边 diff 为空 → pitch=[] → `[]<15` 空布尔
    % 短路 || 崩溃；无需相邻对时视为满足（numel==1 表示 >=2 端口才判）
    if numel(pitchIn)==1 && pitchIn < opts.PITCH_MIN || numel(pitchOut)==1 && pitchOut < opts.PITCH_MIN, ok = false; end
    entry = struct('name', ch.Name, 'path', ch.Path, 'W', W, 'band', band, ...
        'maxIn', maxIn, 'maxOut', maxOut, 'pitchIn', pitchIn, 'pitchOut', pitchOut, 'ok', ok);
    r.hosts(ci) = entry;
end
r.pass = all(arrayfun(@(h) h.ok, r.hosts));
% 扩展：全部画布（root+子系统，数据层跳过）In/Out 端口卡同带行距（R-08② 15px）
% ——与 verify_layout port_gap_check（==3d 桶）口径对齐；pwr_setup root 卡 6px 带漏检血检。
badCards = 0;
try
    subs = find_system(bdroot, 'LookUnderMasks','all','FollowLinks','on','IncludeCommented','on','BlockType','SubSystem');
    subs = [{bdroot}, subs'];
catch
    subs = {};
end
for ci = 1:numel(subs)
    cc = subs{ci};
    try
        sfbt = char(get_param(cc, 'SFBlockType'));
        if strcmpi(sfbt, 'Chart') || strcmpi(sfbt, 'SF'), continue; end
    catch
    end
    crd = find_system(cc, 'SearchDepth',1, 'LookUnderMasks','all', 'IncludeCommented','on', 'BlockType','Inport');
    crd = [crd; find_system(cc, 'SearchDepth',1, 'LookUnderMasks','all', 'IncludeCommented','on', 'BlockType','Outport')];
    rw = zeros(0, 4);
    for k = 1:numel(crd)
        try, pp = get_param(crd{k}, 'Position'); catch, continue; end
        rw(end+1, :) = pp(1:4); %#ok<AGROW>
    end
    if isempty(rw), continue; end
    rw = sortrows(rw, 2);
    for i = 1:size(rw, 1)
        for j = i-1:-1:1
            if rw(j,3) <= rw(i,1) || rw(i,3) <= rw(j,1), continue; end
            if rw(i,2) - rw(j,4) < opts.PITCH_MIN, badCards = badCards + 1; end
            break;
        end
    end
end
r.cards = badCards;
if badCards > 0, r.pass = false; end
bdclose all;
end
